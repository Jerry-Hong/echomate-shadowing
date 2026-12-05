import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenAiCompatibleProvider, resetTokenFieldMemo } from '../../electron/main/services/llm/openai-compatible'
import {
  REASONING_FIRST_CHUNK_STALL_MS,
  STREAM_STALL_MS,
  collectStream,
  isRetryableStreamError,
  stallGuard,
  streamWithRetry,
} from '../../electron/main/services/llm/stream'
import { LlmError } from '../../electron/main/services/llm/types'

/**
 * 推理分支首片前放宽到 90 秒（v2.1-M4-7，Xixi 2026-11-27 定）。全部离线，用替身 fetch，时间按比例缩小。
 *
 * 来历：M4-7 第二轮真调 gpt-5.6-terra 首片 0.7~25.0 秒，离 30 秒的卡住判定只差 5 秒；
 * 推理期间可能一个字节都不发，再多想一点就被当成"卡住"，短重试让它从头再想一遍。
 *
 * 口径：
 *   · 只给推理分支（这次发的是 `max_completion_tokens`）；非推理照旧 30 秒；
 *   · 只管**首片之前**，第一段正文之后恢复 30 秒；"首片"是第一段正文，不是第一个字节；
 *   · 推理分支首片前等满了抛 `LLM_THINKING_TIMEOUT`，**不自动重试**；
 *   · 走到推理分支时回调 `onThinking` 一次（界面换成「模型还在思考」）。
 *
 * ⚠️ 真实 OpenAI 推理期间发不发字节、实际首片多久，要 M4-7 terra 重跑看（脚本的 firstByteMs）。
 */

const OPENAI_400 = {
  error: {
    message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    param: 'max_tokens',
    code: 'unsupported_parameter',
  },
}
const REQ = { system: 'sys', user: 'usr', maxTokens: 4500, format: 'text' as const }
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
const text = (t: string) => sse({ choices: [{ delta: { content: t } }] })
/** 推理期间可能先来的那种：只带 role、没有正文 */
const roleOnly = sse({ choices: [{ delta: { role: 'assistant', content: '' } }] })
const stop = sse({ choices: [{ delta: {}, finish_reason: 'stop' }] })

/** 一段响应：每片之前等多久（ms）+ 内容。等待期间响应 abort，和真连接一样 */
type Part = { wait: number; data: string }

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new DOMException('aborted', 'AbortError'))
    })
  })
}

/**
 * @param reasoning true = 先回一个"改用 max_completion_tokens"的 400（走推理分支），再回流；
 *                  false = 直接回流（非推理分支，发的是 max_tokens）
 */
function timedFetch(parts: Part[], reasoning: boolean) {
  let call = 0
  return vi.fn(async (_url: string, init?: RequestInit) => {
    call++
    if (reasoning && call === 1) {
      return { ok: false, status: 400, headers: new Headers(), json: async () => OPENAI_400, body: null } as unknown as Response
    }
    const signal = init?.signal ?? null
    const enc = new TextEncoder()
    let i = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (i >= parts.length) return c.close()
        try {
          await sleep(parts[i].wait, signal)
        } catch (e) {
          return c.error(e)
        }
        c.enqueue(enc.encode(parts[i++].data))
      },
    })
    return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response
  })
}

/** 时间按比例缩小：30 秒 → 30ms，90 秒 → 90ms */
const STALL = 30
const FIRST = 90

function provider(fetchImpl: ReturnType<typeof timedFetch>) {
  return new OpenAiCompatibleProvider(
    { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6-terra' },
    'sk-test',
    fetchImpl as unknown as typeof fetch,
  )
}

async function run(fetchImpl: ReturnType<typeof timedFetch>, onThinking = vi.fn()) {
  const opts = { stallMs: STALL, reasoningFirstChunkStallMs: FIRST, onThinking }
  return collectStream(provider(fetchImpl), REQ, opts).then(
    (t) => ({ text: t, error: null as (Error & { code?: string }) | null }),
    (e: Error & { code?: string }) => ({ text: null, error: e }),
  )
}

beforeEach(() => resetTokenFieldMemo())
afterEach(() => resetTokenFieldMemo())

describe('常量', () => {
  it('推理分支首片前 90 秒，其余 30 秒', () => {
    expect(REASONING_FIRST_CHUNK_STALL_MS).toBe(90_000)
    expect(STREAM_STALL_MS).toBe(30_000)
  })
})

describe('stallGuard 的两段阈值', () => {
  it('首片前按 firstChunkStall 的值算；started() 之后恢复 stallMs', async () => {
    const g = stallGuard(20)
    g.firstChunkStall(80)
    await new Promise((r) => setTimeout(r, 40))
    expect(g.stalled()).toBe(false) // 超过 20 还没断：首片前用的是 80
    g.started()
    await new Promise((r) => setTimeout(r, 40))
    expect(g.stalled()).toBe(true) // 首片之后 20 就断
    expect(g.beforeFirstChunk()).toBe(false)
    g.done()
  })

  it('首片之后再调 firstChunkStall 无效', async () => {
    const g = stallGuard(20)
    g.started()
    g.firstChunkStall(500)
    await new Promise((r) => setTimeout(r, 40))
    expect(g.stalled()).toBe(true)
    g.done()
  })
})

describe('推理分支：首片前放宽、首片后恢复', () => {
  it('首片前想了 60（> 30、< 90）：不判卡住，照常写完；onThinking 回调一次', async () => {
    const onThinking = vi.fn()
    const r = await run(timedFetch([{ wait: 60, data: text('讲解') }, { wait: 0, data: stop }], true), onThinking)
    expect(r.error).toBeNull()
    expect(r.text).toBe('讲解')
    expect(onThinking).toHaveBeenCalledTimes(1)
  })

  it('"首片"是第一段正文不是第一个字节：先来一片只带 role 的空分片，之后想 60 也不判卡住', async () => {
    const r = await run(
      timedFetch([{ wait: 0, data: roleOnly }, { wait: 60, data: text('讲解') }, { wait: 0, data: stop }], true),
    )
    expect(r.error).toBeNull()
    expect(r.text).toBe('讲解')
  })

  it('首片前等满 90：抛 LLM_THINKING_TIMEOUT（不是 LLM_NETWORK），文案说清想了多久、没有自动再试', async () => {
    const r = await run(timedFetch([{ wait: 200, data: text('太晚了') }], true))
    expect(r.error?.code).toBe('LLM_THINKING_TIMEOUT')
    expect(r.error?.message).toContain('没有自动再试')
    expect(r.error?.message).toContain('重新生成')
  })

  it('首片之后恢复 30：写了一段之后停 60 → 照常按卡住报 LLM_NETWORK', async () => {
    const r = await run(timedFetch([{ wait: 0, data: text('前半') }, { wait: 60, data: text('后半') }], true))
    expect(r.error?.code).toBe('LLM_NETWORK')
  })
})

describe('阳性对照：非推理分支照旧 30', () => {
  it('首片前停 60 就按卡住报 LLM_NETWORK；onThinking 一次都不调', async () => {
    const onThinking = vi.fn()
    const r = await run(timedFetch([{ wait: 60, data: text('讲解') }], false), onThinking)
    expect(r.error?.code).toBe('LLM_NETWORK')
    expect(onThinking).not.toHaveBeenCalled()
  })

  it('首片前 10 就来了：照常写完', async () => {
    const r = await run(timedFetch([{ wait: 10, data: text('讲解') }, { wait: 0, data: stop }], false))
    expect(r.text).toBe('讲解')
  })
})

describe('推理分支首片前等满了：不自动重试（Xixi 2026-11-27 定，由用户点「重新生成」）', () => {
  it('LLM_THINKING_TIMEOUT 不算可重试；LLM_NETWORK 仍然算（阳性对照）', () => {
    expect(isRetryableStreamError(new LlmError('LLM_THINKING_TIMEOUT', 'x'))).toBe(false)
    expect(isRetryableStreamError(new LlmError('LLM_NETWORK', 'x'))).toBe(true)
  })

  it('经过 streamWithRetry（explain-service 用的那一层）：上游只开了一次', async () => {
    const f = timedFetch([{ wait: 200, data: text('太晚了') }], true)
    const p = provider(f)
    let opened = 0
    const err = await (async () => {
      for await (const _ of streamWithRetry(
        () => {
          opened++
          return p.stream(REQ, { stallMs: STALL, reasoningFirstChunkStallMs: FIRST })
        },
        { sleep: async () => {} },
      ));
    })().then(
      () => null,
      (e: Error & { code?: string }) => e,
    )
    expect(err?.code).toBe('LLM_THINKING_TIMEOUT')
    expect(opened).toBe(1)
  })
})
