import Anthropic from '@anthropic-ai/sdk'
import type { LlmProviderKind } from '@shared/types'
import { STREAM_STALL_MS, stallGuard, stallMessage } from './stream'
import {
  LlmError,
  QUOTA_MESSAGE,
  classifyHttpStatus,
  httpStatusMessage,
  parseRetryAfterMs,
  rateLimitMessage,
  truncatedError,
  type LlmProvider,
  type LlmRequest,
  type LlmStreamOptions,
  type TruncationCause,
} from './types'

/**
 * Anthropic 原生模式。走官方 SDK，不走 OpenAI 兼容层。
 *
 * 关于 thinking：这里**故意一个 thinking 参数都不传**。
 * BYOK 意味着 model 是用户自己填的字符串，可能是任何一代模型，而各代对
 * thinking 的接受度正好互斥——新模型收到 budget_tokens 报 400，老模型收到
 * adaptive 报 400，Fable 5 收到 disabled 也报 400。不传是唯一对所有模型都
 * 合法的写法，各模型按自己的默认值走。查词这种任务也不需要额外推理。
 */

const TIMEOUT_MS = 60_000

/**
 * 流式里哪些 stop_reason 算"没写完"（v2.1-M4-3）。
 * `end_turn` / `stop_sequence` 是正常写完；`tool_use` / `pause_turn` 这条路用不到。
 */
const ANTHROPIC_TRUNCATION: Record<string, TruncationCause> = {
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  refusal: 'filter',
}

export class AnthropicProvider implements LlmProvider {
  readonly kind: LlmProviderKind = 'anthropic'
  readonly model: string

  private readonly client: Anthropic

  constructor(settings: { model: string; baseUrl?: string }, apiKey: string) {
    this.model = settings.model.trim()
    this.client = new Anthropic({
      apiKey,
      timeout: TIMEOUT_MS,
      // 留空就用官方地址；填了就走自建代理（有些用户用网关转发）
      ...(settings.baseUrl?.trim() ? { baseURL: settings.baseUrl.trim() } : {}),
    })
  }

  async complete(req: LlmRequest): Promise<string> {
    let message: Anthropic.Message
    try {
      message = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: req.maxTokens,
          system: req.system,
          messages: [{ role: 'user', content: req.user }],
        },
        /**
         * 让调用方决定由谁重试（v2-M0 §2.4）。
         *
         * SDK 默认 `maxRetries: 2`，而且 `shouldRetry` 对 **429 无条件返回 true**
         * （纯看 status，不区分限流和欠费），等待时间还会**原样遵守服务端给的
         * retry-after**（上限 2³¹-1 ms ≈ 24 天）。
         *
         * 补标点那条路传 0，原因有二：
         *   · 次数会**相乘**——我们重试 4 次 × SDK 3 次 = 单块 12 个请求，
         *     正好在被限流的时候火上浇油；
         *   · SDK 的那次 sleep 发生在 `messages.create()` 内部，
         *     我们那 60 秒的总等待额度**根本看不见它**，等于形同虚设。
         * 查词不传，保持 SDK 默认——单次用户发起的请求不存在相乘，
         * 而它对瞬时 5xx 的重试是实打实的好处。
         */
        req.providerRetries === undefined ? undefined : { maxRetries: req.providerRetries },
      )
    } catch (e) {
      throw toLlmError(e, this.model)
    }

    // 安全分类器可能拒答，这时 content 是空的——不先判 stop_reason 就去读
    // content[0] 会拿到 undefined，表现成莫名其妙的解析失败。
    if (message.stop_reason === 'refusal') {
      throw new LlmError('LLM_BAD_OUTPUT', '模型拒绝回答这个词条，换一个词或换个模型试试。')
    }

    const text = message.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('')

    if (!text.trim()) {
      throw new LlmError('LLM_BAD_OUTPUT', '模型返回了空内容。')
    }
    return text
  }

  /**
   * 流式（v2.1-M3-1，§6.2）。SDK 自带，不用自己解 SSE。
   *
   * 只取 `content_block_delta` 里的 `text_delta`：别的事件
   * （`message_start` / `ping` / `content_block_start` / `message_delta`）
   * 都不带正文。⚠️ 不认识的事件类型**一律跳过，不抛**——
   * SDK 升级时新增事件类型是常事，为一个没见过的事件把整篇讲解判死不值得。
   */
  async *stream(req: LlmRequest, opts: LlmStreamOptions = {}): AsyncIterable<string> {
    const guard = stallGuard(opts.stallMs ?? STREAM_STALL_MS, opts.signal)

    try {
      let yielded = false
      /** 流末 `message_delta` 里的 stop_reason。不发就留空，按写完了算（见下面） */
      let stopReason = ''

      try {
        const stream = this.client.messages.stream(
          {
            model: this.model,
            max_tokens: req.maxTokens,
            system: req.system,
            messages: [{ role: 'user', content: req.user }],
          },
          {
            signal: guard.signal,
            // 谁来重试：同 complete()，见那边那段长注释（#28 的流式版在 stream.ts）
            ...(req.providerRetries === undefined ? {} : { maxRetries: req.providerRetries }),
          },
        )

        for await (const event of stream) {
          guard.reset()

          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            yielded = true
            yield event.delta.text
            continue
          }
          // 为什么停下来。非流式那边是看 message.stop_reason，流式里它在 message_delta
          if (event.type === 'message_delta' && event.delta.stop_reason) {
            stopReason = event.delta.stop_reason
          }
        }
      } catch (e) {
        if (guard.stalled()) throw new LlmError('LLM_NETWORK', stallMessage(STREAM_STALL_MS))
        // 用户取消：原样抛，让上层转成"已取消"而不是报错（§6.2）
        if (opts.signal?.aborted) throw e
        throw toLlmError(e, this.model)
      }

      // 拒答且一个字都没出：说清是拒答，不是笼统的"空内容"
      if (stopReason === 'refusal' && !yielded) {
        throw new LlmError('LLM_BAD_OUTPUT', '模型拒绝回答这个词条，换一个词或换个模型试试。')
      }
      if (!yielded) throw new LlmError('LLM_BAD_OUTPUT', '模型返回了空内容。')

      /*
        ⚠️⚠️ **有内容、但没写完 → 抛 `LLM_TRUNCATED`**（v2.1-M4-3）。

        M3-1 原来的口径是"吐了半篇之后才被拒答 → 不报错，那半篇是有用的"。
        "有用"这一半仍然成立：异常抛在所有分片交出去**之后**，界面上半篇照旧留着
        （§6.5「保留已生成的部分」）。错的是"不报错"那一半——正常结束就会入库，
        而半篇入了库之后一直命中，"这个词的讲解永远是断的"，不报错。
        抛出去之后 explain-service 的 `putExplain` / 同步生词本都不执行。

        `max_tokens` 那一种原来**根本没记**，撞上限的半篇就是这么被当成写完了的。

        ⚠️ `complete()` 不跟着改：它的调用方是补标点，截断的那段是有用的
        （同 openai-compatible.ts 里那段注释）。
        ⚠️ 没收到 stop_reason 时按写完了算——和 OpenAI 兼容那边同一个口径。
      */
      const cause = ANTHROPIC_TRUNCATION[stopReason]
      if (cause) throw truncatedError(cause)
    } finally {
      guard.done()
    }
  }
}

/**
 * SDK 异常 → 结构化错误。
 * 用 SDK 的类型化异常判断，不去匹配错误文本；并且**不透传原始 message**——
 * 供应商的错误体里可能带请求信息。
 */
export function toLlmError(e: unknown, model: string): LlmError {
  // 用 SDK 的类型化异常判断，不去匹配错误文本。
  // 顺序要紧：APIConnectionError 在 TS SDK 里是 APIError 的子类，先判具体的。
  if (e instanceof Anthropic.APIConnectionError) {
    return new LlmError('LLM_NETWORK', '连不上 Anthropic，检查网络或代理设置。')
  }
  if (e instanceof Anthropic.NotFoundError) {
    return new LlmError('UNKNOWN', `模型 "${model}" 不存在或没有权限（404），检查模型名。`)
  }
  if (e instanceof Anthropic.APIError) {
    /**
     * 429 的两种含义（v2-M0 §2.4）。
     *
     * Anthropic 比 OpenAI 好办：它的错误体自带 `type`，
     * **`billing_error` 和 `rate_limit_error` 是两个独立的类型**
     * （见 SDK 的 `resources/shared.d.ts` 的 ErrorType），不用去猜。
     */
    const type = anthropicErrorType(e)
    if (type === 'billing_error') return new LlmError('LLM_QUOTA', QUOTA_MESSAGE)

    if (type === 'rate_limit_error' || e.status === 429) {
      return new LlmError(
        'LLM_RATE_LIMIT',
        rateLimitMessage('anthropic'),
        parseRetryAfterMs(e.headers),
      )
    }
    if (typeof e.status === 'number') {
      return new LlmError(classifyHttpStatus(e.status), httpStatusMessage(e.status))
    }
  }
  return new LlmError('UNKNOWN', '调用 Anthropic 失败。')
}

/** 错误体里的 `error.type`。SDK 把解析后的响应体放在 `APIError.error` 上 */
function anthropicErrorType(e: InstanceType<typeof Anthropic.APIError>): string | null {
  const type = (e.error as { error?: { type?: unknown } } | undefined)?.error?.type
  return typeof type === 'string' ? type : null
}
