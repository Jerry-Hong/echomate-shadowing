import type { AppError, AppErrorCode, LlmProviderKind } from '@shared/types'

/**
 * BYOK 的 LLM 抽象（TDD ADR-5）。
 *
 * 上层（lookup-service）只认这个接口，永远不知道背后是 Anthropic 还是
 * OpenAI 兼容服务。换供应商 = 换一个实现，查词逻辑一行不动。
 */

export interface LlmRequest {
  system: string
  user: string
  maxTokens: number
  /**
   * **推理分支**用的上限（v2.1-M4-7）。OpenAI 兼容 provider 发 `max_completion_tokens` 时用它，
   * 发 `max_tokens` 时用 `maxTokens`。不给 = 两种字段都用 `maxTokens`（补标点那条路就不给）。
   * 推理 token 也算在 `max_completion_tokens` 里，所以讲解给推理分支多留一截（`EXPLAIN_REASONING_MAX_TOKENS`）。
   * Anthropic provider 不看它（思考型 Claude 的同一个问题记在 BACKLOG #65）。
   */
  reasoningMaxTokens?: number
  /**
   * 这次要的是 JSON 还是纯文本。默认 'json'（查词那条路一直是这样）。
   *
   * ⚠️ 这个字段不是可有可无的修饰。OpenAI 的 `response_format: json_object`
   * 有一条硬性前提：**messages 里必须出现 "json" 这个词**，否则整个请求 400。
   * 补标点要的是纯文本、提示词又是全中文的，把 JSON 模式硬套上去
   * 会 100% 打不通——而且报的是"HTTP 400，检查模型名与接口地址"，
   * 看起来像配置错了，实际配置完全正确。
   */
  format?: 'json' | 'text'
  /**
   * 允许 **provider 自己**重试几次。只有 Anthropic 用得上——它的 SDK 自带重试，
   * 默认 `maxRetries: 2`；OpenAI 兼容那条走的是裸 fetch，本来就不重试。
   *
   * 补标点传 0，把重试策略收归我们自己（见 punctuation-service 的限流处理）。
   * 不传 = 保持 SDK 默认，查词走的就是这条。
   *
   * 为什么不用 `format === 'text'` 当判据：那是"要什么格式"，这是"谁来重试"，
   * 两件事。拿一个当另一个的代理，迟早会在改格式时把重试策略也一起改掉。
   */
  providerRetries?: number
}

export interface LlmStreamOptions {
  /**
   * 用户取消。**必须真的传到上游**（fetch 的 signal / SDK 的 signal），
   * 不是只在界面上丢掉后面的分片——那样 token 照花（§6.3）。
   */
  signal?: AbortSignal
  /** 多久没有新字节算卡住，默认 {@link STREAM_STALL_MS}。注入只为单测不用真等 */
  stallMs?: number
  /**
   * 推理分支首片之前的卡住阈值，默认 `REASONING_FIRST_CHUNK_STALL_MS`（90 秒，v2.1-M4-7）。
   * 注入只为单测不用真等。
   */
  reasoningFirstChunkStallMs?: number
  /**
   * provider 判定这次走的是**推理分支**时回调一次（v2.1-M4-7）：
   * OpenAI 兼容 provider 发的是 `max_completion_tokens`（被 400 告知换字段、或之前已经记住）。
   * explain 那条路据此给界面推 `thinking`，让首片前的提示变成「模型还在思考」。
   */
  onThinking?: () => void
}

export interface LlmProvider {
  readonly kind: LlmProviderKind
  readonly model: string
  /** 返回模型输出的纯文本。解析 JSON 是上层的事——各家都只保证"给你一段文本" */
  complete(req: LlmRequest): Promise<string>
  /**
   * 流式（v2.1-M3-1，TDD §6.2）。yield 的是**文本增量**，拼起来就是全文。
   *
   * ⚠️ **刻意是必填的，不做成可选。** 做成可选的话，"这个 provider 压根没实现流式"
   * 和"命中缓存所以没调模型"在用例里长得一模一样（v2 §11a 的教训：
   * 只验"调用次数是 0"的用例，在根本没接上的时候同样是绿的）。
   *
   * 三条约定：
   *   · 一个字都没产出就结束 = 失败（`LLM_BAD_OUTPUT`），不是"空讲解"；
   *   · 卡住（久久没有新字节）抛 `LLM_NETWORK`，和"用户取消"分开（见 stream.ts）；
   *   · 用户取消时**原样抛 abort**，不包成 LlmError——包了界面会把一次正常的取消
   *     报成"连不上供应商"。
   */
  stream(req: LlmRequest, opts?: LlmStreamOptions): AsyncIterable<string>
}

/**
 * LLM 相关错误。
 *
 * ⚠️ message 里**绝不能**出现 key。供应商的错误响应体经常会把请求头回显出来，
 * 所以这里只放我们自己写的中文说明 + 状态码，不透传原始响应体。
 */
export class LlmError extends Error {
  readonly code: AppErrorCode

  constructor(
    code: AppErrorCode,
    message: string,
    /**
     * 供应商说了"过 N 毫秒再来"时带上（只有 `LLM_RATE_LIMIT` 才有意义）。
     * 上层据此决定等多久；**没有这个值不代表不能重试**，只是得自己退避。
     */
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'LlmError'
    this.code = code
  }

  toAppError(): AppError {
    return { code: this.code, message: this.message }
  }
}

/**
 * 流式讲解"有内容但没写完"的两种原因（v2.1-M4-3）。
 *
 *   · `length` —— 撞上 max_tokens（OpenAI `length`；Anthropic `max_tokens` /
 *     `model_context_window_exceeded`）；
 *   · `filter` —— 被供应商中途掐断（OpenAI `content_filter`；Anthropic `refusal`）。
 */
export type TruncationCause = 'length' | 'filter'

/**
 * ⚠️ 撞上限那句**不许暗示"重新生成就能好"**（Xixi 2026-11-13 定）：
 * 同一个词、同一套提示词、同一个上限，重新生成多半还会撞上。
 * 按钮照旧叫「重新生成」，但文案只陈述发生了什么。
 * 真要治，是 M4-7 真调时统计撞上限的频率，去调提示词长度或 `EXPLAIN_MAX_TOKENS`（`@shared/explain-max-tokens`），
 * 而不是让用户反复点（TDD §7.7）。
 */
export const TRUNCATED_MESSAGE: Record<TruncationCause, string> = {
  length: '讲解太长，写到一半被截断了，已显示的部分没有保存。',
  filter: '讲解被供应商中途打断了（内容过滤），已显示的部分没有保存。',
}

/** 推理分支首片前等满了（v2.1-M4-7）。只陈述发生了什么，不暗示再点一次就能好 */
export function thinkingTimeoutMessage(ms: number): string {
  return `模型想了 ${Math.round(ms / 1000)} 秒还没开始写，已经停下，没有自动再试。要不要再等一次，点「重新生成」。`
}

export function truncatedError(cause: TruncationCause): LlmError {
  return new LlmError('LLM_TRUNCATED', TRUNCATED_MESSAGE[cause])
}

/** HTTP 状态码 → 结构化错误码。OpenAI 兼容与 Anthropic 用的是同一套语义 */
export function classifyHttpStatus(status: number): AppErrorCode {
  if (status === 401 || status === 403) return 'LLM_AUTH'
  if (status === 429) return 'LLM_RATE_LIMIT'
  if (status >= 500) return 'LLM_NETWORK'
  return 'UNKNOWN'
}

/**
 * 429 的**两种**含义，以及怎么分开（v2-M0 §2.4）。
 *
 * 2026-10-02 真机上遇到的：长视频补标点时 OpenAI 回
 *   `Rate limit reached … tokens per min (TPM): Limit 30000, Used 29820 … try again in 398ms`
 * 当时 `LLM_RATE_LIMIT` 被当成致命错误，一次 429 就把整篇标点放弃了。
 * 但 429 其实有两种，处理方式完全相反：
 *
 * | 种类 | 怎么认 | 能不能重试 |
 * |---|---|---|
 * | 速率限流（TPM/RPM） | OpenAI `code: rate_limit_exceeded`；Anthropic `type: rate_limit_error` | **能**，等一下就恢复 |
 * | 余额/额度用完 | OpenAI `code: insufficient_quota`；Anthropic `type: billing_error` | **不能**，等多久都一样 |
 *
 * ⚠️ 认不出种类时**按可重试处理**。两个方向的代价不对称：
 * 把可恢复的限流当死局，用户整篇标点白丢；把死局当限流，最多白等到总额度上限
 * （60 秒，见 punctuation-service）然后照常回退。
 */
export const QUOTA_MESSAGE = '账号余额或额度用完了，请到供应商后台查看。'

/** 带上供应商名字，和 YouTube 的 IP 限流一眼分开（后者是 `YT_RATE_LIMITED`） */
export function rateLimitMessage(provider: LlmProviderKind): string {
  const who = provider === 'anthropic' ? 'Anthropic' : 'LLM 供应商'
  return `${who}限流了（每分钟用量超了），稍等一下再试。`
}

/** 单次最多等多久。服务端说等 10 分钟也不能真等——那是在替用户做决定 */
export const MAX_SINGLE_WAIT_MS = 20_000

interface HeaderLike {
  get(name: string): string | null | undefined
}

/**
 * 供应商让我们等多久（毫秒）。认不出来返回 undefined，由上层自己退避。
 *
 * 三个来源，按可信度排：
 *   1. `retry-after-ms` 头 —— **毫秒**。非标准但 OpenAI / Anthropic 都发
 *   2. `retry-after` 头 —— **秒**（RFC 7231）
 *   3. 错误文本里的 `try again in 398ms` / `1.2s` / `2m`
 *
 * ⚠️ 单位必须分清：同样是 `398`，头里带 `-ms` 是 0.4 秒，不带是 6.6 分钟。
 * 搞反的后果一个是狂轰滥炸、一个是干等——而且都不报错。
 *
 * 只认数字形式的 `retry-after`。RFC 允许 HTTP-date，但那需要读时钟，
 * 会让这里不再是纯函数（测试就得伪造时间）；实测各家 LLM 供应商都发数字。
 * 认不出就当没有，退回上层的指数退避——代价只是等得不那么精确。
 */
export function parseRetryAfterMs(
  headers: HeaderLike | null | undefined,
  message = '',
): number | undefined {
  const ms = Number(headers?.get('retry-after-ms'))
  if (Number.isFinite(ms) && ms > 0) return ms

  const seconds = Number(headers?.get('retry-after'))
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000

  const m = /try again in\s*([\d.]+)\s*(ms|s|m)\b/i.exec(message)
  if (!m) return undefined

  const value = Number(m[1])
  if (!Number.isFinite(value) || value <= 0) return undefined

  const unit = m[2].toLowerCase()
  return unit === 'ms' ? value : unit === 's' ? value * 1000 : value * 60_000
}

export function httpStatusMessage(status: number): string {
  switch (classifyHttpStatus(status)) {
    case 'LLM_AUTH':
      return 'API key 被拒绝（401/403）。检查设置页里的 key 是否正确、是否有这个模型的权限。'
    case 'LLM_RATE_LIMIT':
      return '被供应商限流了（429），过一会儿再试。'
    case 'LLM_NETWORK':
      return `供应商服务端出错（HTTP ${status}），稍后重试。`
    default:
      return `供应商返回 HTTP ${status}，请求没被接受。检查模型名与接口地址是否正确。`
  }
}
