import type { LlmProviderKind } from '@shared/types'
import { sseEvents } from './sse'
import { REASONING_FIRST_CHUNK_STALL_MS, STREAM_STALL_MS, stallGuard, stallMessage } from './stream'
import {
  LlmError,
  QUOTA_MESSAGE,
  classifyHttpStatus,
  httpStatusMessage,
  parseRetryAfterMs,
  rateLimitMessage,
  thinkingTimeoutMessage,
  truncatedError,
  type LlmProvider,
  type LlmRequest,
  type LlmStreamOptions,
  type TruncationCause,
} from './types'

/**
 * OpenAI 兼容模式：一个实现覆盖 OpenAI / 通义千问 / DeepSeek / Kimi 等。
 *
 * 用 fetch 直接打 /chat/completions，不引 openai sdk——各家兼容的就是这个
 * HTTP 形状本身，多一层 sdk 反而会因为它自己的新特性而不兼容。
 */

const TIMEOUT_MS = 60_000

/**
 * 把用户填的地址补成 /chat/completions。
 *
 * 用户填什么的都有：带不带尾斜杠、填不填 /v1、甚至直接贴完整端点。
 * 这里全部接住——填错地址的报错是"connect failed"，排查起来很痛苦。
 */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) throw new LlmError('NO_LLM_KEY', 'OpenAI 兼容模式需要填接口地址（base URL）。')
  if (/\/chat\/completions$/.test(base)) return base
  return `${base}/chat/completions`
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>
  error?: { message?: string }
}

/** 流式的一片。和非流式的区别只有一个：内容在 `delta` 里而不是 `message` 里 */
interface StreamChunk {
  choices?: Array<{ delta?: { content?: string | null }; finish_reason?: string | null }>
}

/** 供应商为什么停下来。'stop' 以外都意味着这次回答是**残缺的** */
const FINISH_REASON_HINT: Record<string, string> = {
  length: '输出达到 max_tokens 上限被截断。',
  content_filter: '输出被供应商的内容过滤器中断（和你的文本未必有关，长篇逐字转写很容易误触）。',
}

/**
 * 流式里哪些 finish_reason 算"没写完"（v2.1-M4-3）。
 * 只列认得的两种；不认识的（`stop` / `tool_calls` / 网关自造的）一律按写完了算。
 */
const OPENAI_TRUNCATION: Record<string, TruncationCause> = {
  length: 'length',
  content_filter: 'filter',
}

/** 长得像密钥的片段，一律抹掉再往外说 */
const KEY_SHAPED = /\b(?:sk|pk|api|key|token)[-_][A-Za-z0-9_-]{8,}/gi

/**
 * 从错误响应里取出供应商自己的说明。
 *
 * ⚠️ 只取 `error.message` 这一个字段，**绝不透传整个响应体**——
 * 有些网关会把请求头原样回显，那等于把 key 写进界面和日志。
 * 取出来之后再抹一遍像密钥的片段，双保险。
 *
 * 为什么非要取：OpenAI 的 400 会明确写出哪里不对
 * （比如 "'messages' must contain the word 'json'..."），
 * 而我们原来只说"HTTP 400，检查模型名与接口地址"——
 * 结果就是对着一个完全正确的模型名和地址查了半天。
 */
export function providerErrorDetail(body: unknown): string | null {
  const message = (body as ChatCompletionResponse | null)?.error?.message
  if (typeof message !== 'string' || !message.trim()) return null
  return message.trim().replace(KEY_SHAPED, '<redacted>').slice(0, 300)
}

/**
 * 供应商给的机器可读错误码（OpenAI 的 `error.code`）。
 * 429 时靠它区分"速率限流"和"额度用完"——两者 HTTP 状态完全相同。
 * 不是所有兼容服务都发这个字段，拿不到时上层按可重试处理。
 */
export function providerErrorCode(body: unknown): string | null {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code
  return typeof code === 'string' && code.trim() ? code.trim() : null
}

/** 输出上限用哪个字段名（v2.1-M4-7，见 `OpenAiCompatibleProvider.post`） */
export type TokenLimitField = 'max_tokens' | 'max_completion_tokens'

/**
 * 哪些「地址 + 模型」已经被供应商告知要用 `max_completion_tokens`。
 * **模块级**：provider 每次请求现建（`access.ts`），记在实例上等于没记。
 * 只在内存里，重启之后第一次请求再碰一次 400（不计费），不写进设置。
 */
const COMPLETION_TOKEN_MODELS = new Set<string>()

const tokenFieldKey = (url: string, model: string) => `${url}\n${model}`

/** 只给用例用：每条用例从"什么都没记"开始，免得上一条记下的影响下一条 */
export function resetTokenFieldMemo(): void {
  COMPLETION_TOKEN_MODELS.clear()
}

/**
 * 供应商是不是在说"别用 max_tokens，改用 max_completion_tokens"。
 *
 * OpenAI 的原话（M4-7 真调，gpt-5.6-luna / terra）：
 *   `Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.`
 * 结构化字段（`param` / `code`）这次真调没记下来，所以两种都认：
 *   · `error.param === 'max_tokens'` 且 `error.code === 'unsupported_parameter'`；
 *   · 或者 `error.message` 里点名了 `max_completion_tokens`。
 * ⚠️ 只认 400。别的状态码、或者 400 但没提这个字段（模型名错了、json 模式前提没满足……）一律不换。
 */
export function wantsMaxCompletionTokens(status: number, body: unknown): boolean {
  if (status !== 400) return false
  const err = (body as { error?: { param?: unknown; code?: unknown; message?: unknown } } | null)?.error
  if (!err || typeof err !== 'object') return false
  if (err.param === 'max_tokens' && err.code === 'unsupported_parameter') return true
  return typeof err.message === 'string' && err.message.includes('max_completion_tokens')
}

/** 换成 max_completion_tokens 之后仍然 400 时的文案（不再说"检查模型名与接口地址"） */
export const MAX_COMPLETION_TOKENS_REJECTED =
  '供应商返回 HTTP 400：这个模型不收 max_tokens，已经按它的要求改用 max_completion_tokens 重发了一次，还是没被接受。'

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly kind: LlmProviderKind = 'openai-compatible'
  readonly model: string

  private readonly url: string
  private readonly apiKey: string
  private readonly fetchImpl: typeof fetch

  constructor(
    settings: { baseUrl: string; model: string },
    apiKey: string,
    fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.model = settings.model.trim()
    this.url = chatCompletionsUrl(settings.baseUrl)
    this.apiKey = apiKey
    this.fetchImpl = fetchImpl
  }

  async complete(req: LlmRequest): Promise<string> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS)

    let res: Response
    try {
      res = await this.post(req, false, ac.signal, (e) => {
        // ⚠️ 不要把原始异常 message 拼进来：某些 fetch 实现会把完整请求（含 header）
        // 放进错误里，那就等于把 key 写进日志和界面了。
        const aborted = e instanceof Error && e.name === 'AbortError'
        return new LlmError(
          'LLM_NETWORK',
          aborted ? '请求超时，供应商没在 60 秒内回应。' : '连不上供应商，检查接口地址和网络。',
        )
      })
    } finally {
      clearTimeout(timer)
    }

    const data = (await res.json()) as ChatCompletionResponse
    const text = data.choices?.[0]?.message?.content ?? ''
    const reason = data.choices?.[0]?.finish_reason ?? ''

    if (!text.trim()) {
      // 空内容 + finish_reason 才说得清是怎么回事。
      // 只说"返回了空内容"的话，内容过滤和配额耗尽长得一模一样。
      const hint = FINISH_REASON_HINT[reason]
      throw new LlmError(
        'LLM_BAD_OUTPUT',
        hint ? `供应商返回了空内容：${hint}` : '供应商返回了空内容。',
      )
    }

    // ⚠️ 截断了但**有内容**时照样返回。
    // 实测 gpt-4o 做长篇逐字转写会在中途被 content_filter 掐断，
    // 但掐断之前那一段是完全正确的。把它当失败扔掉，等于白花一次钱——
    // 上层（补标点）会接着没补完的地方继续问。
    return text
  }

  /**
   * 流式（v2.1-M3-1，§6.2）。和 `complete()` 发**同一个 body，只多一个 `stream: true`**。
   *
   * ⚠️ 这一条是刻意的：body 多一个字段少一个字段都可能让某家兼容服务 400，
   * 而那种错误读起来像"模型名写错了"（#6 之后那次 `response_format` 的教训，
   * 见 LlmRequest.format 的注释：离线用例全绿、真机 100% 打不通）。
   * 所以除了 `stream: true`，这里**不额外加** `stream_options` 之类的东西。
   */
  async *stream(req: LlmRequest, opts: LlmStreamOptions = {}): AsyncIterable<string> {
    const guard = stallGuard(opts.stallMs ?? STREAM_STALL_MS, opts.signal)
    /*
      推理分支（v2.1-M4-7）：这次发的是 max_completion_tokens = 供应商要过换字段 = 推理型模型。
      首片之前放宽到 90 秒，并告诉上层"它在想"（界面换成「模型还在思考」）。见 REASONING_FIRST_CHUNK_STALL_MS。
    */
    const reasoningFirstMs = opts.reasoningFirstChunkStallMs ?? REASONING_FIRST_CHUNK_STALL_MS
    let reasoning = false
    const onField = (field: TokenLimitField) => {
      if (field !== 'max_completion_tokens' || reasoning) return
      reasoning = true
      guard.firstChunkStall(reasoningFirstMs)
      opts.onThinking?.()
    }
    const abortError = (e: unknown) =>
      this.streamAbortError(e, guard, opts.signal, reasoning ? reasoningFirstMs : null)

    try {
      const res = await this.post(req, true, guard.signal, abortError, onField)
      if (!res.body) throw new LlmError('LLM_BAD_OUTPUT', '供应商没有返回流式内容。')

      let yielded = false
      let finishReason = ''

      try {
        for await (const payload of sseEvents(byteStream(res.body, guard.reset))) {
          // `[DONE]` 不是 JSON，别拿去 parse（parse 失败会被下面吞掉，表现是流不结束）
          if (payload === '[DONE]') break

          const parsed = parseStreamChunk(payload)
          if (parsed.finishReason) finishReason = parsed.finishReason
          if (parsed.text) {
            // 第一段正文：从此按 30 秒算卡住（推理分支首片前那 90 秒到此为止）
            if (!yielded) guard.started()
            yielded = true
            yield parsed.text
          }
        }
      } catch (e) {
        throw abortError(e)
      }

      /*
        一个字都没来 = 失败，不是"空讲解"。
        和 `complete()` 同一个判断、同一句提示：内容过滤和额度耗尽在这一层
        长得一模一样，只说"空内容"的话没人分得出是哪一种。
      */
      if (!yielded) {
        const hint = FINISH_REASON_HINT[finishReason]
        throw new LlmError(
          'LLM_BAD_OUTPUT',
          hint ? `供应商返回了空内容：${hint}` : '供应商返回了空内容。',
        )
      }

      /*
        ⚠️⚠️ **有内容、但没写完 → 抛 `LLM_TRUNCATED`**（v2.1-M4-3）。

        抛在**所有分片都交出去之后**：界面已经拿到了半篇（§6.5「保留已生成的部分」），
        而 explain-service 的 for-await 收到这个异常，`putExplain` / 同步生词本
        都不会执行——半篇不入库、也不盖掉生词本里原本完整的那份。
        不抛的话，断掉的那篇会被当成写完了存进去，之后一直命中，
        表现是"这个词的讲解永远是断的"，不报错。

        ⚠️ 这和 `complete()` 里"截断了但有内容照样返回"**是有意相反的**：
        那边的调用方是补标点，它会接着没补完的地方继续问，半段是有用的；
        这边的调用方是讲解缓存，半篇进了库就再也修不好。别把其中一处当 bug "修"成另一处。

        ⚠️ **完全没有 finish_reason 时按"写完了"处理**（Xixi 2026-11-13 定）：
        有些 OpenAI 兼容网关根本不发它，按截断算的话那些用户每一篇都存不下来。
        真实流末那一片带不带它，留给 §0.2 ⑰ 的探针 A 去核实。
      */
      const cause = OPENAI_TRUNCATION[finishReason]
      if (cause) throw truncatedError(cause)
    } finally {
      // 生成器被提前丢弃（用户关掉卡片）时也会走到这儿，计时器必须清掉
      guard.done()
    }
  }

  /**
   * 请求体。`complete()` 和 `stream()` 共用：**只差一个 `stream: true`**（见 stream() 上面那段），
   * 再加上输出上限用哪个字段名（v2.1-M4-7，见 `post`）。
   */
  private body(req: LlmRequest, stream: boolean, field: TokenLimitField): string {
    return JSON.stringify({
      model: this.model,
      // 推理分支（max_completion_tokens）用 reasoningMaxTokens：推理 token 也算在里面（v2.1-M4-7）。
      // 不给就和 max_tokens 一样用 maxTokens（补标点）
      [field]: field === 'max_completion_tokens' ? (req.reasoningMaxTokens ?? req.maxTokens) : req.maxTokens,
      ...(stream ? { stream: true } : {}),
      // 要 JSON 时才开 JSON 模式：让服务端自己保证是 JSON，
      // 不支持这个字段的服务会忽略它，我们还有解析 + 重试兜底。
      //
      // ⚠️ 要纯文本时**必须不带这个字段**。OpenAI 规定开了 json_object
      // 就得在 messages 里出现 "json" 这个词，否则整个请求 400——
      // 补标点要的是纯文本、提示词又全是中文，硬带上去就是 100% 打不通。
      ...(req.format === 'text' ? {} : { response_format: { type: 'json_object' } }),
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
    })
  }

  /**
   * 发请求，拿到 2xx 的响应；非 2xx 一律翻成 LlmError 抛出。`complete()` 和 `stream()` 共用。
   *
   * ## ⚠️⚠️ `max_tokens` → `max_completion_tokens`：**只按供应商自己的报错换**（v2.1-M4-7）
   *
   * M4-7 真调：gpt-5.6-luna / terra 16 篇全部 400
   * `Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.`
   * —— 用户在设置页填 gpt-5.x 就**永远解不了词、补不了标点**。
   *
   * 不能一刀切改成新字段：DeepSeek / 通义 / Kimi 这些兼容服务认的是 `max_tokens`，
   * 不认识的字段有的 400、**有的静默忽略**——忽略更糟，请求等于没有上限，截断防护（M4-3）也跟着失效。
   * 也不按模型名判断（名单会过期，OpenRouter / Azure 之类的代理也在转 gpt-5），
   * 也不按"地址是 api.openai.com"判断（那会改掉 gpt-4o 这条已经真调验过的请求形状）。
   *
   * 所以：默认发 `max_tokens`；**只有**供应商回 400、而且明说要改用 `max_completion_tokens`
   * （`wantsMaxCompletionTokens`）时，换字段、同一个数值**重发一次**，并按「地址 + 模型」记在模块级的
   * `COMPLETION_TOKEN_MODELS` 里（provider 是每次请求现建的，记在实例上等于没记），
   * 这次运行里同一个模型之后直接发新字段。
   *   · 重发发生在**第一片之前**，界面上看不出来；400 不计费。
   *   · 只换一次：换过之后再 400 就照常报错（`throwForResponse` 的 `field` 参数换一句文案）。
   *   · 已经取消了就不重发。
   *
   * ⚠️ 推理模型的推理 token 也算在这个上限里。要不要给这条分支加余量 / 传 `reasoning_effort`，
   * 等 M4-7 重跑的数据（TDD §7.7）；`reasoning_effort` 和这里是同一类问题——别的模型收到可能 400。
   */
  private async post(
    req: LlmRequest,
    stream: boolean,
    signal: AbortSignal,
    onFetchError: (e: unknown) => unknown,
    /** 每次发请求之前告诉调用方这次用的哪个上限字段（stream 据此认出推理分支） */
    onField?: (field: TokenLimitField) => void,
  ): Promise<Response> {
    const memo = tokenFieldKey(this.url, this.model)
    let field: TokenLimitField = COMPLETION_TOKEN_MODELS.has(memo) ? 'max_completion_tokens' : 'max_tokens'

    for (;;) {
      onField?.(field)
      let res: Response
      try {
        res = await this.fetchImpl(this.url, {
          method: 'POST',
          signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: this.body(req, stream, field),
        })
      } catch (e) {
        throw onFetchError(e)
      }
      if (res.ok) return res

      const body: unknown = await res.json().catch(() => null)
      // field 只会从 max_tokens 换到 max_completion_tokens 一次，所以这个循环最多跑两趟
      if (field === 'max_tokens' && !signal.aborted && wantsMaxCompletionTokens(res.status, body)) {
        COMPLETION_TOKEN_MODELS.add(memo)
        field = 'max_completion_tokens'
        continue
      }
      this.throwForResponse(res.status, res.headers, body, field)
    }
  }

  /** HTTP 错误 → LlmError。`complete()` 和 `stream()` 共用一套，口径不许漂 */
  private throwForResponse(
    status: number,
    headers: Headers,
    body: unknown,
    field: TokenLimitField,
  ): never {
    const res = { status, headers }
    const detail = providerErrorDetail(body)

    /**
     * 429 的两种含义必须分开（v2-M0 §2.4）——它们 HTTP 上一模一样，
     * 处理方式却相反。判据见 llm/types.ts 里 QUOTA_MESSAGE 上面那段。
     */
    if (res.status === 429) {
      if (providerErrorCode(body) === 'insufficient_quota') {
        throw new LlmError('LLM_QUOTA', QUOTA_MESSAGE)
      }
      // 认不出 code 也按可重试的限流处理（两个方向的代价不对称，见同一段注释）
      throw new LlmError(
        'LLM_RATE_LIMIT',
        rateLimitMessage(this.kind),
        parseRetryAfterMs(res.headers, detail ?? ''),
      )
    }

    /*
      已经换成 max_completion_tokens 还是 400：通用那句"检查模型名与接口地址"在这里是**误导**——
      模型名和地址都对（供应商刚刚亲口要了新字段），再去查它们是白查。
      说清楚已经换过、仍没被接受，把供应商的原话透出来。
    */
    const base =
      field === 'max_completion_tokens' && res.status === 400
        ? MAX_COMPLETION_TOKENS_REJECTED
        : httpStatusMessage(res.status)
    throw new LlmError(classifyHttpStatus(res.status), detail ? `${base}供应商说：${detail}` : base)
  }

  /**
   * 流式过程中抛出来的东西该变成什么。
   *
   * 三条路，顺序要紧：
   *   1. 卡住 —— 抖动，`LLM_NETWORK`，上层可以重试（#28）；
   *   2. 用户取消 —— **原样抛**，上层转成"已取消"状态；
   *   3. 其余 —— 连不上。⚠️ 不透传原始 message（某些 fetch 实现会把含 header 的
   *      完整请求放进错误里，那等于把 key 写进界面和日志）。
   */
  private streamAbortError(
    e: unknown,
    guard: { stalled: () => boolean; beforeFirstChunk: () => boolean },
    external?: AbortSignal,
    /** 推理分支首片前的阈值；不是推理分支传 null */
    reasoningFirstMs: number | null = null,
  ) {
    if (guard.stalled()) {
      /*
        推理分支、还一个字没写就等满了：**不是网络抖动**，别报成可重试的 LLM_NETWORK——
        那样短重试会让模型再从头想一遍（v2.1-M4-7，Xixi 定不自动重试，卡片上给「重新生成」）。
      */
      if (reasoningFirstMs !== null && guard.beforeFirstChunk()) {
        return new LlmError('LLM_THINKING_TIMEOUT', thinkingTimeoutMessage(reasoningFirstMs))
      }
      return new LlmError('LLM_NETWORK', stallMessage(STREAM_STALL_MS))
    }
    if (external?.aborted) return e
    if (e instanceof LlmError) return e
    return new LlmError('LLM_NETWORK', '连不上供应商，检查接口地址和网络。')
  }
}

/** 流式分片里的一片：拿到的增量文本，以及供应商为什么停下来 */
export function parseStreamChunk(payload: string): { text: string; finishReason: string } {
  let data: StreamChunk | null = null
  try {
    data = JSON.parse(payload) as StreamChunk
  } catch {
    /*
      ⚠️ 解析不了的一片**丢掉就好，不许抛**。
      各家会在流里塞自己的东西（心跳、usage、`[DONE]` 之外的哨兵），
      为一片不认识的东西把整篇讲解判死，是拿一点杂音换掉用户已经等到的内容。
    */
    return { text: '', finishReason: '' }
  }

  const choice = data?.choices?.[0]
  return {
    text: choice?.delta?.content ?? '',
    finishReason: choice?.finish_reason ?? '',
  }
}

/**
 * `ReadableStream` → 字节的 async iterable，顺手重置"卡住"计时器。
 *
 * 用 `getReader()` 而不是直接 `for await (const c of body)`：
 * Node 的 web 流支持异步迭代，但 Electron 各版本里这件事不保证一致，
 * 而 `getReader()` 是哪儿都认的那条路（M1 的 `streamToFile` 也是这么读的）。
 */
async function* byteStream(
  body: ReadableStream<Uint8Array>,
  onBytes: () => void,
): AsyncIterable<Uint8Array> {
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      // 来了字节就把"卡住"的计时重新开始。⚠️ 心跳注释行也算活着——
      // 那正是心跳的用处（见 sse.ts 里那段）
      onBytes()
      if (value) yield value
    }
  } finally {
    // 生成器被提前丢弃时要松开锁，否则连接会挂着不放
    reader.releaseLock()
  }
}
