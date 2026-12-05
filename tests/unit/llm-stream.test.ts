import { describe, expect, it, vi } from 'vitest'
import { AnthropicProvider } from '../../electron/main/services/llm/anthropic'
import { FakeLlmProvider, chunkText } from '../../electron/main/services/llm/fake'
import {
  OpenAiCompatibleProvider,
  parseStreamChunk,
} from '../../electron/main/services/llm/openai-compatible'
import { SseParser, sseEvents } from '../../electron/main/services/llm/sse'
import {
  DEFAULT_STREAM_RETRY_WAIT_MS,
  MAX_STREAM_RETRY_WAIT_MS,
  collectStream,
  isRetryableStreamError,
  stallGuard,
  streamRetryWaitMs,
  streamWithRetry,
} from '../../electron/main/services/llm/stream'
import { LlmError } from '../../electron/main/services/llm/types'

/**
 * v2.1-M3-1 流式（TDD §6.2 / §6.6）。全部离线。
 *
 * ⚠️ 这一层**验不到**的那件事，M3-1 收尾时要真调一次模型才算完（§6.7 最后一条）：
 * 流式的**请求形状**——`stream: true` 的 body 被不被接受、各家 delta 字段叫什么、
 * `[DONE]` 发不发。替身按我们自己的理解发数据，所以理解错了它一样绿
 * （记忆点：替身不发真实请求，请求形状验不到；上一次是写死的 `response_format`，
 * 离线全绿、真机 100% 打不通）。
 */

const REQ = { system: 'sys', user: 'usr', maxTokens: 512, format: 'text' as const }

// ---------------------------------------------------------------------------
// SSE 解析：这一层唯一真正难的事是「分片边界和事件边界毫无关系」
// ---------------------------------------------------------------------------

describe('SseParser', () => {
  const push = (parser: SseParser, ...parts: string[]) => parts.flatMap((p) => parser.push(p))

  it('一次喂进来好几条事件，按序交出载荷', () => {
    const p = new SseParser()
    expect(push(p, 'data: a\n\ndata: b\n\n')).toEqual(['a', 'b'])
  })

  it('切在 data: 中间也要凑得回来', () => {
    const p = new SseParser()
    // 网络把 `data: hello` 切成了 `da` + `ta: hel` + `lo\n\n`
    expect(push(p, 'da', 'ta: hel', 'lo\n\n')).toEqual(['hello'])
  })

  it('一个分片里有两条完整事件 + 半条', () => {
    const p = new SseParser()
    expect(push(p, 'data: 1\n\ndata: 2\n\ndata: 3')).toEqual(['1', '2'])
    expect(push(p, '\n\n')).toEqual(['3'])
  })

  it('三种行分隔符都认（\\n / \\r\\n / \\r）', () => {
    expect(push(new SseParser(), 'data: a\r\n\r\n')).toEqual(['a'])
    expect(push(new SseParser(), 'data: b\r\r')).toEqual(['b'])
  })

  it('心跳注释行丢掉，不当成载荷', () => {
    const p = new SseParser()
    expect(push(p, ': ping\n\n', 'data: x\n\n')).toEqual(['x'])
  })

  it('data:x 没空格也认，而且只吃掉一个空格', () => {
    expect(push(new SseParser(), 'data:x\n\n')).toEqual(['x'])
    expect(push(new SseParser(), 'data:  x\n\n')).toEqual([' x'])
  })

  it('一个事件里多条 data 行按 \\n 拼起来（SSE 的规定）', () => {
    expect(push(new SseParser(), 'data: a\ndata: b\n\n')).toEqual(['a\nb'])
  })

  it('event / id / retry 这些字段不参与', () => {
    const p = new SseParser()
    expect(push(p, 'event: message\nid: 7\nretry: 100\ndata: x\n\n')).toEqual(['x'])
  })

  it('⚠️ 最后一条事件后面没有空行时，end() 要把它交出来', () => {
    const p = new SseParser()
    expect(push(p, 'data: last')).toEqual([])
    // 不收这一下的表现是"讲解每次都少最后一句"，而且不报错
    expect(p.end()).toEqual(['last'])
  })

  it('[DONE] 原样交给上层，不在这一层处理', () => {
    expect(push(new SseParser(), 'data: [DONE]\n\n')).toEqual(['[DONE]'])
  })
})

describe('sseEvents', () => {
  it('多字节字符被切开也不出乱码', async () => {
    const full = new TextEncoder().encode('data: 中文讲解\n\n')
    // 切在第一个汉字的 3 个字节中间
    const parts = [full.slice(0, 7), full.slice(7)]
    const got: string[] = []
    for await (const e of sseEvents((async function* () {
      yield* parts
    })())) {
      got.push(e)
    }
    expect(got).toEqual(['中文讲解'])
  })
})

describe('parseStreamChunk', () => {
  it('取 delta.content 和 finish_reason', () => {
    expect(parseStreamChunk('{"choices":[{"delta":{"content":"你好"}}]}')).toEqual({
      text: '你好',
      finishReason: '',
    })
    expect(
      parseStreamChunk('{"choices":[{"delta":{},"finish_reason":"length"}]}').finishReason,
    ).toBe('length')
  })

  it('认不出来的一片丢掉就好，不许抛', () => {
    expect(parseStreamChunk('not json at all')).toEqual({ text: '', finishReason: '' })
    expect(parseStreamChunk('{"usage":{"total_tokens":9}}')).toEqual({
      text: '',
      finishReason: '',
    })
  })
})

// ---------------------------------------------------------------------------
// 卡住看门狗
// ---------------------------------------------------------------------------

describe('stallGuard', () => {
  it('一直不 reset 就超时，而且认得出是"卡住"不是"取消"', async () => {
    const guard = stallGuard(10)
    await new Promise((r) => setTimeout(r, 30))
    expect(guard.signal.aborted).toBe(true)
    expect(guard.stalled()).toBe(true)
    guard.done()
  })

  it('一直有字节来就不超时', async () => {
    const guard = stallGuard(30)
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 10))
      guard.reset()
    }
    expect(guard.signal.aborted).toBe(false)
    guard.done()
  })

  it('⚠️ 外部取消时 signal 也断，但 stalled() 必须是 false', () => {
    const ac = new AbortController()
    const guard = stallGuard(10_000, ac.signal)
    ac.abort()
    expect(guard.signal.aborted).toBe(true)
    // 分不开的表现是：用户点一下取消，界面给他报"连不上供应商"
    expect(guard.stalled()).toBe(false)
    guard.done()
  })
})

// ---------------------------------------------------------------------------
// #28 的短重试
// ---------------------------------------------------------------------------

describe('streamWithRetry', () => {
  const collect = async (it: AsyncIterable<string>) => {
    const out: string[] = []
    for await (const c of it) out.push(c)
    return out
  }

  /** 按脚本开流：每次调用用下一个脚本 */
  function scripted(...scripts: Array<string[] | Error>) {
    const attempts: number[] = []
    const start = (attempt: number): AsyncIterable<string> => {
      attempts.push(attempt)
      const script = scripts[Math.min(attempt, scripts.length - 1)]
      return (async function* () {
        if (script instanceof Error) throw script
        for (const c of script) yield c
      })()
    }
    return { start, attempts }
  }

  const sleep = vi.fn(async () => {})

  it('首片之前失败 → 重试一次就成功', async () => {
    const { start, attempts } = scripted(new LlmError('LLM_NETWORK', '连不上'), ['甲', '乙'])
    expect(await collect(streamWithRetry(start, { sleep }))).toEqual(['甲', '乙'])
    expect(attempts).toEqual([0, 1])
  })

  it('⚠️ 已经出过分片之后失败 → 不重试，原样抛，已生成的部分留着', async () => {
    const boom = new LlmError('LLM_NETWORK', '断了')
    const start = (): AsyncIterable<string> =>
      (async function* () {
        yield '甲'
        throw boom
      })()

    const got: string[] = []
    await expect(async () => {
      for await (const c of streamWithRetry(start, { sleep })) got.push(c)
    }).rejects.toBe(boom)
    // 重启上游会把屏幕上的文字重写一遍或者接成两段，两种都比如实报错糟
    expect(got).toEqual(['甲'])
  })

  it('不值得重试的错（AUTH）一次就抛', async () => {
    const { start, attempts } = scripted(new LlmError('LLM_AUTH', 'key 不对'), ['不该到这儿'])
    await expect(collect(streamWithRetry(start, { sleep }))).rejects.toThrow(LlmError)
    expect(attempts).toEqual([0])
  })

  it('重试上限：默认 1 次，也就是最多开两条流', async () => {
    const { start, attempts } = scripted(
      new LlmError('LLM_RATE_LIMIT', '限流'),
      new LlmError('LLM_RATE_LIMIT', '还限流'),
      ['不该到这儿'],
    )
    await expect(collect(streamWithRetry(start, { sleep }))).rejects.toThrow('还限流')
    expect(attempts).toEqual([0, 1])
  })

  it('retries: 0 = 一次都不重试', async () => {
    const { start, attempts } = scripted(new LlmError('LLM_NETWORK', '断'), ['x'])
    await expect(collect(streamWithRetry(start, { retries: 0, sleep }))).rejects.toThrow('断')
    expect(attempts).toEqual([0])
  })

  it('用户已经取消了就不重试', async () => {
    const ac = new AbortController()
    ac.abort()
    const { start, attempts } = scripted(new LlmError('LLM_NETWORK', '断'), ['x'])
    await expect(collect(streamWithRetry(start, { signal: ac.signal, sleep }))).rejects.toThrow('断')
    expect(attempts).toEqual([0])
  })

  it('等待时间：供应商说多久就多久，但不超过 3 秒；没说就 500ms', () => {
    expect(streamRetryWaitMs(new LlmError('LLM_RATE_LIMIT', 'x'))).toBe(
      DEFAULT_STREAM_RETRY_WAIT_MS,
    )
    expect(streamRetryWaitMs(new LlmError('LLM_RATE_LIMIT', 'x', 800))).toBe(800)
    // 服务端说等 5 分钟也不能真等 —— 那是替用户做决定
    expect(streamRetryWaitMs(new LlmError('LLM_RATE_LIMIT', 'x', 300_000))).toBe(
      MAX_STREAM_RETRY_WAIT_MS,
    )
  })

  it('isRetryableStreamError 只认限流和网络', () => {
    expect(isRetryableStreamError(new LlmError('LLM_RATE_LIMIT', 'x'))).toBe(true)
    expect(isRetryableStreamError(new LlmError('LLM_NETWORK', 'x'))).toBe(true)
    expect(isRetryableStreamError(new LlmError('LLM_AUTH', 'x'))).toBe(false)
    expect(isRetryableStreamError(new LlmError('LLM_QUOTA', 'x'))).toBe(false)
    expect(isRetryableStreamError(new LlmError('LLM_BAD_OUTPUT', 'x'))).toBe(false)
    // 取消抛的不是 LlmError —— 它必须天然落在"不重试"这边
    expect(isRetryableStreamError(new DOMException('aborted', 'AbortError'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// OpenAI 兼容的流式
// ---------------------------------------------------------------------------

/**
 * 等 `ms` 毫秒；期间 signal 被 abort 就**像真实 fetch 那样 reject**。
 *
 * ⚠️⚠️ 这一条是**破坏验证 ⑤ 当场抓出来的**（2026-11-05）。
 * 第一版的假 fetch 在"等下一片"的时候**完全不理 signal**，于是
 * 把 `byteStream` 里那句"来了字节就重置卡住计时"整个删掉，45 条用例**全绿**——
 * 因为卡住超时 abort 之后，假的流照样把剩下的分片吐完了，没人拦它。
 * 真实 fetch 会在 abort 的那一刻让 `reader.read()` 直接 reject。
 * 替身不照着这个来，"卡住"这件事就一条都验不到（§5.8 坑 (e)：
 * 破坏验证全绿时先怀疑用例）。
 */
function abortRace(signal: AbortSignal | null | undefined, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(new DOMException('aborted', 'AbortError'))
    if (signal?.aborted) return fail()
    const timer = Number.isFinite(ms) ? setTimeout(resolve, ms) : undefined
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        fail()
      },
      { once: true },
    )
  })
}

/**
 * 造一个会流式回数据的 fetch。
 * `hold` = 吐完之后挂住不动（等 abort）；`gapMs` = 每片之前先等一会儿。
 * 两种情况下**都**认 signal，理由见 {@link abortRace}。
 */
function streamFetch(
  parts: string[],
  opts: { hold?: boolean; gapMs?: number; ok?: boolean; status?: number; body?: unknown } = {},
) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if (opts.ok === false) {
      return {
        ok: false,
        status: opts.status ?? 500,
        json: async () => opts.body ?? null,
        headers: new Headers(),
        body: null,
      } as unknown as Response
    }

    const signal = init?.signal ?? undefined
    const encoder = new TextEncoder()
    let i = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i >= parts.length) {
          if (!opts.hold) return controller.close()
          // 挂住：和真实的"连接还在、对面不说话"一样，只有 abort 能把它弄醒
          return abortRace(signal, Infinity)
        }
        if (opts.gapMs) await abortRace(signal, opts.gapMs)
        controller.enqueue(encoder.encode(parts[i++]))
      },
    })

    return { ok: true, status: 200, body, headers: new Headers() } as unknown as Response
  })
}

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
const delta = (content: string) => sse({ choices: [{ delta: { content } }] })

function openai(fetchImpl: ReturnType<typeof streamFetch>) {
  return new OpenAiCompatibleProvider(
    { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    'sk-secret',
    fetchImpl as unknown as typeof fetch,
  )
}

describe('OpenAiCompatibleProvider.stream', () => {
  it('分片按序到达，[DONE] 之后就结束', async () => {
    const fetchImpl = streamFetch([delta('一'), delta('二'), 'data: [DONE]\n\n', delta('不该要')])
    const got: string[] = []
    for await (const c of openai(fetchImpl).stream(REQ)) got.push(c)
    expect(got).toEqual(['一', '二'])
  })

  it('body 和 complete() 一样，只多一个 stream: true', async () => {
    const fetchImpl = streamFetch([delta('x')])
    await collectStream(openai(fetchImpl), REQ)

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body.stream).toBe(true)
    expect(body.model).toBe('deepseek-chat')
    expect(body.max_tokens).toBe(512)
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ])
    // format: 'text' 时绝不能带 response_format（带了 OpenAI 100% 400，见 LlmRequest.format）
    expect(body.response_format).toBeUndefined()
    /*
      产品也不带 stream_options（stream() 上面那段：只多 stream 这一个字段）。
      M4-7 对比脚本为了拿 token 数会加 `stream_options.include_usage`——**只在脚本的 fetch 包装里加**，
      这一条钉住它没漏进产品（TDD §7.4a）。
    */
    expect(body.stream_options).toBeUndefined()
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-secret')
  })

  it('认不出来的那一片跳过，整条流照常往下走', async () => {
    const fetchImpl = streamFetch([delta('一'), ': ping\n\n', 'data: 不是 JSON\n\n', delta('二')])
    expect(await collectStream(openai(fetchImpl), REQ)).toBe('一二')
  })

  it('一个字都没来 = 失败，而且说得出是被截断还是被过滤', async () => {
    const fetchImpl = streamFetch([sse({ choices: [{ delta: {}, finish_reason: 'length' }] })])
    await expect(collectStream(openai(fetchImpl), REQ)).rejects.toThrow(/空内容.*截断/)
  })

  /*
    ⚠️⚠️ 截断（v2.1-M4-3）。三件事要一起钉：
      · 分片**全部交出去之后**才抛——界面要留着半篇（§6.5）；
      · 抛的是 `LLM_TRUNCATED`——explain-service 收到异常才不会入库；
      · `stop` 和"没有 finish_reason"都**不算**——阳性对照，判据写宽了会让每一篇都存不下来。
  */
  describe('有内容但没写完 → LLM_TRUNCATED（v2.1-M4-3）', () => {
    async function drain(fetchImpl: ReturnType<typeof streamFetch>) {
      const got: string[] = []
      const outcome = await (async () => {
        for await (const c of openai(fetchImpl).stream(REQ)) got.push(c)
      })().then(
        () => null,
        (e: unknown) => e,
      )
      return { got, outcome }
    }

    it('length：分片照样全部交出，然后抛 LLM_TRUNCATED，文案不暗示"重新生成就能好"', async () => {
      const { got, outcome } = await drain(
        streamFetch([
          delta('前'),
          delta('半篇'),
          sse({ choices: [{ delta: {}, finish_reason: 'length' }] }),
          'data: [DONE]\n\n',
        ]),
      )
      expect(got).toEqual(['前', '半篇'])
      expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
      expect((outcome as Error).message).toBe('讲解太长，写到一半被截断了，已显示的部分没有保存。')
    })

    it('content_filter：同样抛 LLM_TRUNCATED，说清是被打断', async () => {
      const { got, outcome } = await drain(
        streamFetch([delta('前半篇'), sse({ choices: [{ delta: {}, finish_reason: 'content_filter' }] })]),
      )
      expect(got).toEqual(['前半篇'])
      expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
      expect((outcome as Error).message).toMatch(/中途打断/)
    })

    it('阳性对照：stop 是正常写完，不抛', async () => {
      const { got, outcome } = await drain(
        streamFetch([delta('整篇'), sse({ choices: [{ delta: {}, finish_reason: 'stop' }] })]),
      )
      expect(got).toEqual(['整篇'])
      expect(outcome).toBeNull()
    })

    it('⚠️ 完全没有 finish_reason：按写完了算（有些兼容网关不发；Xixi 2026-11-13 定，⑰ 核实）', async () => {
      const { outcome } = await drain(streamFetch([delta('整篇'), 'data: [DONE]\n\n']))
      expect(outcome).toBeNull()
    })

    /*
      v2.1-M4-7：对比脚本在请求里加 `stream_options.include_usage: true`（只在脚本里）。
      OpenAI 于是在 finish_reason 那一片**之后**、`[DONE]` 之前再发一片
      `{"choices":[],"usage":{…}}`。provider 必须对它视而不见：
        · 不吐字（choices 是空数组，没有 delta）；
        · **不把前面的 finish_reason 冲掉**——冲成空串的话 length 会被当成写完了，
          截断的半篇照样入库，脚本统计出来的"撞上限次数"也跟着变成 0。
    */
    describe('include_usage 那一片（choices: []）不吐字、不影响 finish_reason', () => {
      const usage = sse({
        choices: [],
        usage: {
          prompt_tokens: 1800,
          completion_tokens: 4500,
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      })

      it('length 之后跟一片 usage：照样抛 LLM_TRUNCATED，分片不多不少', async () => {
        const { got, outcome } = await drain(
          streamFetch([
            delta('前'),
            delta('半篇'),
            sse({ choices: [{ delta: {}, finish_reason: 'length' }] }),
            usage,
            'data: [DONE]\n\n',
          ]),
        )
        expect(got).toEqual(['前', '半篇'])
        expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
      })

      it('阳性对照：stop 之后跟一片 usage，照样按写完了收尾', async () => {
        const { got, outcome } = await drain(
          streamFetch([
            delta('整篇'),
            sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
            usage,
            'data: [DONE]\n\n',
          ]),
        )
        expect(got).toEqual(['整篇'])
        expect(outcome).toBeNull()
      })
    })
  })

  it('⚠️ complete() 不跟着改：截断了但有内容照样返回（补标点要接着问没补完的部分）', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ choices: [{ message: { content: '前半段' }, finish_reason: 'length' }] }),
    }))
    const text = await openai(fetchImpl as unknown as ReturnType<typeof streamFetch>).complete(REQ)
    expect(text).toBe('前半段')
  })

  it('HTTP 错误和 complete() 共用一套映射：429 的两种含义仍然分得开', async () => {
    const quota = streamFetch([], {
      ok: false,
      status: 429,
      body: { error: { code: 'insufficient_quota', message: '余额不足' } },
    })
    await expect(collectStream(openai(quota), REQ)).rejects.toMatchObject({ code: 'LLM_QUOTA' })

    const limited = streamFetch([], { ok: false, status: 429, body: {} })
    await expect(collectStream(openai(limited), REQ)).rejects.toMatchObject({
      code: 'LLM_RATE_LIMIT',
    })

    const auth = streamFetch([], { ok: false, status: 401, body: {} })
    await expect(collectStream(openai(auth), REQ)).rejects.toMatchObject({ code: 'LLM_AUTH' })
  })

  it('⚠️ 用户取消：上游真的收到 abort，而且错误原样抛出（不包成 LLM_NETWORK）', async () => {
    const fetchImpl = streamFetch([delta('一')], { hold: true })
    const ac = new AbortController()
    const got: string[] = []

    await expect(async () => {
      for await (const c of openai(fetchImpl).stream(REQ, { signal: ac.signal })) {
        got.push(c)
        ac.abort()
      }
    }).rejects.toMatchObject({ name: 'AbortError' })

    expect(got).toEqual(['一'])
    // 只在界面上丢分片的话 token 照花，所以这一条验的是"真的传到了上游"
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.signal?.aborted).toBe(true)
  })

  it('⚠️ 卡住（久久没有新字节）算 LLM_NETWORK，和取消分开', async () => {
    const fetchImpl = streamFetch([delta('一')], { hold: true })
    await expect(collectStream(openai(fetchImpl), REQ, { stallMs: 20 })).rejects.toMatchObject({
      code: 'LLM_NETWORK',
    })
    await expect(collectStream(openai(fetchImpl), REQ, { stallMs: 20 })).rejects.toThrow(/没有发来新内容/)
  })

  it('一直有字节来就不算卡住 —— 总时长不是超时（M1 §4.2 同款）', async () => {
    /*
      每片间隔 15ms、卡住阈值 40ms，**总时长 75ms 以上**：
      把超时写成"总共多久"的实现在这里一定会误杀，而这条路恰恰是正常的
      （长讲解生成一分钟很常见）。中间夹两条心跳注释行——它们不带正文，
      但算"流还活着"，这正是心跳的用处。
    */
    const parts = [delta('一'), ': ping\n\n', delta('二'), ': ping\n\n', delta('三')]
    const fetchImpl = streamFetch(parts, { gapMs: 15 })
    expect(await collectStream(openai(fetchImpl), REQ, { stallMs: 40 })).toBe('一二三')
  })
})

// ---------------------------------------------------------------------------
// Anthropic 的流式：事件类型筛选是这一层唯一容易错的地方
// ---------------------------------------------------------------------------

type FakeEvent = Record<string, unknown>

/** 把假的事件流塞进 provider。SDK 的 client 是私有字段，这里刻意替换掉 */
function anthropicWith(events: FakeEvent[] | (() => AsyncIterable<FakeEvent>)) {
  const provider = new AnthropicProvider({ model: 'claude-opus-5' }, 'sk-ant-secret')
  const calls: Array<{ body: Record<string, unknown>; options: Record<string, unknown> }> = []
  const iterable =
    typeof events === 'function'
      ? events
      : () =>
          (async function* () {
            for (const e of events) yield e
          })()

  ;(provider as unknown as { client: unknown }).client = {
    messages: {
      stream(body: Record<string, unknown>, options: Record<string, unknown>) {
        calls.push({ body, options })
        return iterable()
      },
    },
  }
  return { provider, calls }
}

const textDelta = (text: string): FakeEvent => ({
  type: 'content_block_delta',
  delta: { type: 'text_delta', text },
})

describe('AnthropicProvider.stream', () => {
  it('只取 text_delta，别的事件一律跳过（而不是抛）', async () => {
    const { provider, calls } = anthropicWith([
      { type: 'message_start', message: {} },
      { type: 'content_block_start', content_block: { type: 'text' } },
      textDelta('一'),
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '想…' } },
      { type: 'ping' },
      { type: 'what_is_this_new_event' },
      textDelta('二'),
      { type: 'content_block_stop' },
      { type: 'message_stop' },
    ])

    expect(await collectStream(provider, { ...REQ, providerRetries: 0 })).toBe('一二')
    expect(calls[0].body).toMatchObject({ model: 'claude-opus-5', max_tokens: 512, system: 'sys' })
    // #28：谁来重试由调用方决定
    expect(calls[0].options).toMatchObject({ maxRetries: 0 })
    expect(calls[0].options.signal).toBeInstanceOf(AbortSignal)
  })

  it('一个字都没来 = 失败', async () => {
    const { provider } = anthropicWith([{ type: 'message_stop' }])
    await expect(collectStream(provider, REQ)).rejects.toMatchObject({ code: 'LLM_BAD_OUTPUT' })
  })

  it('拒答且一个字都没出 → 说清是拒答', async () => {
    const { provider } = anthropicWith([
      { type: 'message_delta', delta: { stop_reason: 'refusal' } },
      { type: 'message_stop' },
    ])
    await expect(collectStream(provider, REQ)).rejects.toThrow(/拒绝回答/)
  })

  /*
    ⚠️⚠️ v2.1-M4-3 改了口径。M3-1 这里是「吐了半篇之后才被拒答 → 不报错，那半篇是有用的」。
    "有用"仍然成立——分片照样全部交出去，界面留着半篇；
    但"不报错"会让半篇被当成写完了入库，之后一直命中。所以现在是：交完再抛。
  */
  async function drainAnthropic(events: FakeEvent[]) {
    const { provider } = anthropicWith(events)
    const got: string[] = []
    const outcome = await (async () => {
      for await (const c of provider.stream(REQ)) got.push(c)
    })().then(
      () => null,
      (e: unknown) => e,
    )
    return { got, outcome }
  }

  it('⚠️ 吐了半篇之后才被拒答 → 半篇照样交出，然后抛 LLM_TRUNCATED（不入库）', async () => {
    const { got, outcome } = await drainAnthropic([
      textDelta('前半篇'),
      { type: 'message_delta', delta: { stop_reason: 'refusal' } },
      { type: 'message_stop' },
    ])
    expect(got).toEqual(['前半篇'])
    expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
    expect((outcome as Error).message).toMatch(/中途打断/)
  })

  it('max_tokens：半篇照样交出，然后抛 LLM_TRUNCATED（M3 时这一种根本没记）', async () => {
    const { got, outcome } = await drainAnthropic([
      textDelta('前'),
      textDelta('半篇'),
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
      { type: 'message_stop' },
    ])
    expect(got).toEqual(['前', '半篇'])
    expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
    expect((outcome as Error).message).toBe('讲解太长，写到一半被截断了，已显示的部分没有保存。')
  })

  it('model_context_window_exceeded 也算撞上限', async () => {
    const { outcome } = await drainAnthropic([
      textDelta('前半篇'),
      { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } },
    ])
    expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
  })

  it('阳性对照：end_turn / stop_sequence / 没有 stop_reason 都是正常写完', async () => {
    for (const tail of [
      [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }],
      [{ type: 'message_delta', delta: { stop_reason: 'stop_sequence' } }],
      [],
    ]) {
      const { got, outcome } = await drainAnthropic([textDelta('整篇'), ...tail])
      expect(got).toEqual(['整篇'])
      expect(outcome).toBeNull()
    }
  })

  it('SDK 抛出来的东西按老那套映射（limit / auth / 连不上）', async () => {
    const { provider } = anthropicWith(() =>
      (async function* (): AsyncIterable<FakeEvent> {
        yield textDelta('x')
        throw new Error('something broke')
      })(),
    )
    await expect(collectStream(provider, REQ)).rejects.toMatchObject({ code: 'UNKNOWN' })
  })
})

// ---------------------------------------------------------------------------
// 替身：M3-4 的截图和 e2e 全靠它
// ---------------------------------------------------------------------------

describe('FakeLlmProvider.stream', () => {
  it('默认按被查的词现编一段，分成好多片 —— 界面"越写越长"才看得出来', async () => {
    const provider = new FakeLlmProvider('ok')
    const chunks: string[] = []
    for await (const c of provider.stream({ ...REQ, user: '【词条】college\n【类型】word' })) {
      chunks.push(c)
    }
    expect(chunks.length).toBeGreaterThan(5)
    const text = chunks.join('')
    expect(text).toContain('college')
    // 有标题行、有分段：M3-4 的截图要看得出整篇的层次
    expect(text).toContain('\n\n')
  })

  it('脚本化分片：想吐几片就几片，按序', async () => {
    const provider = new FakeLlmProvider('ok', { chunks: ['甲', '乙', '丙'] })
    expect(await collectStream(provider, REQ)).toBe('甲乙丙')
  })

  it('脚本化：第 N 片之后断（验"出过分片就不重试"的那一半）', async () => {
    const provider = new FakeLlmProvider('ok', { chunks: ['甲', '乙', '丙'], errorAfter: 2 })
    const got: string[] = []
    await expect(async () => {
      for await (const c of provider.stream(REQ)) got.push(c)
    }).rejects.toMatchObject({ code: 'LLM_NETWORK' })
    expect(got).toEqual(['甲', '乙'])
  })

  it('脚本化：第 N 片之后撞上限 → 抛 LLM_TRUNCATED，文案和真 provider 是同一句（M4-3）', async () => {
    const provider = new FakeLlmProvider('ok', { chunks: ['甲', '乙', '丙'], truncateAfter: 2 })
    const got: string[] = []
    await expect(async () => {
      for await (const c of provider.stream(REQ)) got.push(c)
    }).rejects.toMatchObject({
      code: 'LLM_TRUNCATED',
      message: '讲解太长，写到一半被截断了，已显示的部分没有保存。',
    })
    expect(got).toEqual(['甲', '乙'])
  })

  it('flaky：第一次首片之前就断，第二次正常 —— 正好是 #28 要的那条路', async () => {
    const provider = new FakeLlmProvider('flaky')
    const sleep = vi.fn(async () => {})
    let text = ''
    for await (const c of streamWithRetry(() => provider.stream({ ...REQ, user: 'x' }), { sleep })) {
      text += c
    }
    expect(text).toContain('unknown')
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it('bad：一片都不发就正常结束（上层必须当失败）', async () => {
    const provider = new FakeLlmProvider('bad')
    const got: string[] = []
    for await (const c of provider.stream(REQ)) got.push(c)
    expect(got).toEqual([])
  })

  it('auth：立刻抛，而且这类错不重试', async () => {
    const provider = new FakeLlmProvider('auth')
    const sleep = vi.fn(async () => {})
    await expect(
      collectStream(
        { kind: 'openai-compatible', model: 'x', complete: async () => '', stream: () => streamWithRetry(() => provider.stream(REQ), { sleep }) },
        REQ,
      ),
    ).rejects.toMatchObject({ code: 'LLM_AUTH' })
    expect(sleep).not.toHaveBeenCalled()
  })

  it('⚠️ 取消在分片之间真的生效（替身也要停下来，否则"取消"验不到）', async () => {
    const provider = new FakeLlmProvider('ok', { chunks: ['甲', '乙', '丙'], delayMs: 1 })
    const ac = new AbortController()
    const got: string[] = []

    await expect(async () => {
      for await (const c of provider.stream(REQ, { signal: ac.signal })) {
        got.push(c)
        ac.abort()
      }
    }).rejects.toMatchObject({ name: 'AbortError' })
    expect(got).toEqual(['甲'])
  })

  it('chunkText 按字数切，最后一片短一点', () => {
    expect(chunkText('abcdefg', 3)).toEqual(['abc', 'def', 'g'])
  })
})
