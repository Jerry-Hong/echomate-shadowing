import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_COMPLETION_TOKENS_REJECTED,
  OpenAiCompatibleProvider,
  resetTokenFieldMemo,
  wantsMaxCompletionTokens,
} from '../../electron/main/services/llm/openai-compatible'
import { collectStream } from '../../electron/main/services/llm/stream'

/**
 * `max_tokens` → `max_completion_tokens` 的兜底（v2.1-M4-7）。全部离线，用替身 fetch。
 *
 * 来历：M4-7 真调里 gpt-5.6-luna / terra 16 篇全部 400——
 * `'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.`
 * 用户填 gpt-5.x 就永远解不了词、补不了标点。
 *
 * 口径（Xixi 2026-11-26 定）：**只按供应商自己的报错换字段**。默认照旧 `max_tokens`
 * （第三方兼容服务认的是它；不认识新字段的有的会静默忽略，等于没有上限）。
 *
 * ⚠️ 这里验得到的只是"我们按自己理解的报错形状做了对的事"。真实 OpenAI 的报错长这样、
 * 换完之后真的流得出来，要 M4-7 重跑来证（脚本会记下每篇发了几次、最后用的哪个字段）。
 */

const OPENAI_400 = {
  error: {
    message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    type: 'invalid_request_error',
    param: 'max_tokens',
    code: 'unsupported_parameter',
  },
}

const REQ = { system: 'sys', user: 'usr', maxTokens: 4500, format: 'text' as const }
const OPENAI = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6-luna' }

type Scripted = { status: number; body?: unknown; sse?: string[] }

/** 按顺序回放响应；每次调用记下请求体 */
function scriptedFetch(...script: Scripted[]) {
  const bodies: Array<Record<string, unknown>> = []
  const signals: AbortSignal[] = []
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    /*
      重发没有上限时，这个替身每次都立刻回 400，循环全在微任务里转、永远让不出事件循环——
      用例的超时计时器根本没机会触发，整个 worker 被拖到 SIGABRT（破坏验证 T4 实测）。
      这里设个死线，让"无限重发"变成一条读得懂的红，而不是一次崩溃。
    */
    if (bodies.length >= 5) throw new Error('fetch 被调用了 5 次以上——重发没有上限')
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    if (init?.signal) signals.push(init.signal)
    const s = script[Math.min(bodies.length - 1, script.length - 1)]
    if (s.status !== 200) {
      return { ok: false, status: s.status, headers: new Headers(), json: async () => s.body ?? null, body: null } as unknown as Response
    }
    if (s.sse) {
      const enc = new TextEncoder()
      const parts = s.sse
      let i = 0
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (i >= parts.length) return c.close()
          c.enqueue(enc.encode(parts[i++]))
        },
      })
      return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response
    }
    return { ok: true, status: 200, headers: new Headers(), json: async () => s.body } as unknown as Response
  })
  return { fn, bodies, signals }
}

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
const STREAM_OK = [
  sse({ choices: [{ delta: { content: '讲' } }] }),
  sse({ choices: [{ delta: { content: '解' } }] }),
  sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
  'data: [DONE]\n\n',
]
const COMPLETE_OK = { choices: [{ message: { content: '补好标点的文本。' }, finish_reason: 'stop' }] }

const provider = (fetchImpl: ReturnType<typeof scriptedFetch>['fn'], settings = OPENAI) =>
  new OpenAiCompatibleProvider(settings, 'sk-test', fetchImpl as unknown as typeof fetch)

beforeEach(() => resetTokenFieldMemo())
afterEach(() => resetTokenFieldMemo())

describe('wantsMaxCompletionTokens —— 认不认得出"改用 max_completion_tokens"', () => {
  it('OpenAI 的原样报错：认得出（结构化字段或 message 任一即可）', () => {
    expect(wantsMaxCompletionTokens(400, OPENAI_400)).toBe(true)
    expect(wantsMaxCompletionTokens(400, { error: { param: 'max_tokens', code: 'unsupported_parameter' } })).toBe(true)
    expect(wantsMaxCompletionTokens(400, { error: { message: OPENAI_400.error.message } })).toBe(true)
  })

  it('阳性对照：别的 400、别的状态码、没有 body，一律不认', () => {
    expect(wantsMaxCompletionTokens(400, { error: { message: 'The model `gpt-9` does not exist' } })).toBe(false)
    expect(wantsMaxCompletionTokens(400, { error: { message: "'messages' must contain the word 'json'" } })).toBe(false)
    expect(wantsMaxCompletionTokens(404, OPENAI_400)).toBe(false)
    expect(wantsMaxCompletionTokens(400, null)).toBe(false)
  })
})

describe('stream()：按供应商的报错换字段，重发一次', () => {
  it('第一次 max_tokens → 400 → 第二次 max_completion_tokens（同一个数、不再带 max_tokens），照常流完', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    expect(await collectStream(provider(f.fn), REQ)).toBe('讲解')

    expect(f.fn).toHaveBeenCalledTimes(2)
    expect(f.bodies[0].max_tokens).toBe(4500)
    expect(f.bodies[0]).not.toHaveProperty('max_completion_tokens')
    expect(f.bodies[1].max_completion_tokens).toBe(4500)
    expect(f.bodies[1]).not.toHaveProperty('max_tokens')
    // 除了换字段，两次请求一模一样
    const { max_tokens: _a, ...first } = f.bodies[0]
    const { max_completion_tokens: _b, ...second } = f.bodies[1]
    expect(second).toEqual(first)
  })

  it('记住：同一个地址 + 模型，新建的 provider 一次请求就直接发新字段', async () => {
    const f1 = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    await collectStream(provider(f1.fn), REQ)

    const f2 = scriptedFetch({ status: 200, sse: STREAM_OK })
    expect(await collectStream(provider(f2.fn), REQ)).toBe('讲解')
    expect(f2.fn).toHaveBeenCalledTimes(1)
    expect(f2.bodies[0].max_completion_tokens).toBe(4500)
    expect(f2.bodies[0]).not.toHaveProperty('max_tokens')
  })

  it('记的是「地址 + 模型」：同一个地址换个模型、同一个模型换个地址，都照旧发 max_tokens', async () => {
    const f1 = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    await collectStream(provider(f1.fn), REQ)

    const otherModel = scriptedFetch({ status: 200, sse: STREAM_OK })
    await collectStream(provider(otherModel.fn, { ...OPENAI, model: 'gpt-4o' }), REQ)
    expect(otherModel.bodies[0].max_tokens).toBe(4500)

    const otherHost = scriptedFetch({ status: 200, sse: STREAM_OK })
    await collectStream(provider(otherHost.fn, { ...OPENAI, baseUrl: 'https://openrouter.ai/api/v1' }), REQ)
    expect(otherHost.bodies[0].max_tokens).toBe(4500)
  })

  it('阳性对照：第三方地址默认发 max_tokens；别的 400 不重发，报错和以前一样', async () => {
    const f = scriptedFetch({ status: 400, body: { error: { message: 'Model Not Exist' } } })
    const p = provider(f.fn, { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' })
    await expect(collectStream(p, REQ)).rejects.toThrow(/检查模型名与接口地址.*Model Not Exist/)
    expect(f.fn).toHaveBeenCalledTimes(1)
    expect(f.bodies[0].max_tokens).toBe(4500)
    expect(f.bodies[0]).not.toHaveProperty('max_completion_tokens')
  })

  it('只换一次：换完还是 400 就报错（fetch 一共 2 次），文案不再说"检查模型名与接口地址"', async () => {
    const f = scriptedFetch(
      { status: 400, body: OPENAI_400 },
      { status: 400, body: { error: { message: "Unsupported value: 'max_completion_tokens' is too large" } } },
    )
    const err = await collectStream(provider(f.fn), REQ).then(
      () => null,
      (e: unknown) => e as Error & { code: string },
    )
    expect(f.fn).toHaveBeenCalledTimes(2)
    expect(err?.code).toBe('UNKNOWN')
    expect(err?.message).toBe(`${MAX_COMPLETION_TOKENS_REJECTED}供应商说：Unsupported value: 'max_completion_tokens' is too large`)
    expect(err?.message).not.toContain('检查模型名与接口地址')
  })

  it('换完之后是别的错（401 / 429）：照常按那种错报，不套用"换过字段"那句', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 401, body: {} })
    await expect(collectStream(provider(f.fn), REQ)).rejects.toMatchObject({ code: 'LLM_AUTH' })
  })

  it('已经取消了就不重发', async () => {
    const ac = new AbortController()
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    f.fn.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
      f.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      ac.abort() // 请求在路上时用户关掉了卡片
      return { ok: false, status: 400, headers: new Headers(), json: async () => OPENAI_400, body: null } as unknown as Response
    })
    await expect(collectStream(provider(f.fn), REQ, { signal: ac.signal })).rejects.toBeTruthy()
    expect(f.fn).toHaveBeenCalledTimes(1)
  })
})

describe('complete()（补标点那条路）：同一套兜底', () => {
  it('400 → 换字段重发 → 拿到文本；之后同一个模型直接发新字段', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, body: COMPLETE_OK })
    expect(await provider(f.fn).complete(REQ)).toBe('补好标点的文本。')
    expect(f.fn).toHaveBeenCalledTimes(2)
    expect(f.bodies[1].max_completion_tokens).toBe(4500)
    expect(f.bodies[1]).not.toHaveProperty('max_tokens')
    expect(f.bodies[1]).not.toHaveProperty('stream')

    const again = scriptedFetch({ status: 200, body: COMPLETE_OK })
    await provider(again.fn).complete(REQ)
    expect(again.fn).toHaveBeenCalledTimes(1)
    expect(again.bodies[0].max_completion_tokens).toBe(4500)
  })

  it('stream 记下的，complete 也认（同一个模型，两条路共用一份记忆）', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    await collectStream(provider(f.fn), REQ)
    const c = scriptedFetch({ status: 200, body: COMPLETE_OK })
    await provider(c.fn).complete(REQ)
    expect(c.bodies[0]).not.toHaveProperty('max_tokens')
  })
})

/**
 * 推理分支上限 6000（v2.1-M4-7，Xixi 2026-11-28 定）：provider 发 `max_completion_tokens` 时用 `reasoningMaxTokens`，
 * 发 `max_tokens` 时仍用 `maxTokens`。推理 token 也算在 max_completion_tokens 里（terra 重跑最多用到 4500 的 79%）。
 */
describe('推理分支用 reasoningMaxTokens，非推理仍用 maxTokens', () => {
  const EXPLAIN = { ...REQ, maxTokens: 4500, reasoningMaxTokens: 6000 }

  it('第一次 max_tokens: 4500 → 400 → 第二次 max_completion_tokens: 6000', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    await collectStream(provider(f.fn), EXPLAIN)
    expect(f.bodies[0].max_tokens).toBe(4500)
    expect(f.bodies[1].max_completion_tokens).toBe(6000)
    expect(f.bodies[1]).not.toHaveProperty('max_tokens')
  })

  it('已经记住的推理模型：一上来就是 max_completion_tokens: 6000', async () => {
    const f1 = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, sse: STREAM_OK })
    await collectStream(provider(f1.fn), EXPLAIN)
    const f2 = scriptedFetch({ status: 200, sse: STREAM_OK })
    await collectStream(provider(f2.fn), EXPLAIN)
    expect(f2.bodies[0].max_completion_tokens).toBe(6000)
  })

  it('阳性对照：非推理（第三方 / 没换过字段）仍是 max_tokens: 4500，6000 不漏过去', async () => {
    const f = scriptedFetch({ status: 200, sse: STREAM_OK })
    await collectStream(provider(f.fn, { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }), EXPLAIN)
    expect(f.bodies[0].max_tokens).toBe(4500)
    expect(f.bodies[0]).not.toHaveProperty('max_completion_tokens')
  })

  it('不给 reasoningMaxTokens（补标点那条路）：换字段后仍用 maxTokens', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, body: COMPLETE_OK })
    await provider(f.fn).complete({ ...REQ, maxTokens: 2048 })
    expect(f.bodies[1].max_completion_tokens).toBe(2048)
  })

  it('complete() 给了 reasoningMaxTokens 也一样按分支选', async () => {
    const f = scriptedFetch({ status: 400, body: OPENAI_400 }, { status: 200, body: COMPLETE_OK })
    await provider(f.fn).complete(EXPLAIN)
    expect(f.bodies[0].max_tokens).toBe(4500)
    expect(f.bodies[1].max_completion_tokens).toBe(6000)
  })
})
