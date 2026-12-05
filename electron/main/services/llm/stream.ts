import {
  LlmError,
  MAX_SINGLE_WAIT_MS,
  type LlmProvider,
  type LlmRequest,
  type LlmStreamOptions,
} from './types'

/**
 * 流式的两个横切件（v2.1-M3-1，TDD §6.2 / §6.6）：
 *   · `stallGuard`     —— 超时按"卡住多久"算，不按"总共多久"算
 *   · `streamWithRetry` —— #28 的短重试，**只在还没出过分片之前**
 *
 * 两个都刻意放在 provider 之外：OpenAI 兼容和 Anthropic 对"卡住"和"要不要重试"
 * 必须是同一个口径。各写一份的话，换个供应商就换一套超时行为，
 * 而这种差别只会在真机上、在网络抖动的时候露出来。
 */

/** 多久没有新字节就算卡住。长讲解生成一分钟是正常的，所以这个值管的是"一个字都不来" */
export const STREAM_STALL_MS = 30_000

/**
 * 推理分支**首片之前**的卡住阈值（v2.1-M4-7，Xixi 2026-11-27 定）。
 *
 * M4-7 第二轮真调：gpt-5.6-terra 首片 0.7~25.0 秒（中位 15.9s），#7 的 25 秒离 30 秒只差 5 秒——
 * 推理期间可能一个字节都不发，再多想几百个 token 就会被当成"卡住"，
 * 然后短重试让它**从头再推理一遍**（用户等将近一分钟、推理 token 大概率再算一次钱）。
 *
 * 只给推理分支（OpenAI 兼容 provider 发的是 `max_completion_tokens` 时）：
 * 非推理模型首片 0.5 秒，真断线时不该让它们白等 90 秒。
 * **首片之后**照旧 `STREAM_STALL_MS`——已经开始写了还停 30 秒，那是真的卡了。
 * "首片"指第一段**正文**，不是第一个字节：推理期间先来一片只带 role 的空分片，不算开始写。
 */
export const REASONING_FIRST_CHUNK_STALL_MS = 90_000

/** #28：最多重试几次。1 = 总共最多调两次 */
export const STREAM_RETRY_LIMIT = 1

/** #28：单次最多等多久。服务端说等 5 分钟也不能真等——那是在替用户做决定 */
export const MAX_STREAM_RETRY_WAIT_MS = 3_000

/** 供应商没说等多久时，自己退避这么久 */
export const DEFAULT_STREAM_RETRY_WAIT_MS = 500

/**
 * 「卡住」看门狗。
 *
 * 用法：建一个 → 把 `signal` 交给 fetch / SDK → 每收到字节调一次 `reset()` →
 * 出错时先问 `stalled()`。做完（含生成器被提前丢弃）一定要 `done()` 清掉计时器。
 *
 * ⚠️ **"卡住"和"用户取消"必须分开。** 两者在 fetch 眼里都是 abort，
 * 混成一个的表现是：用户点一下取消，界面给他报"连不上供应商"。
 * 认法和 M1 下载 yt-dlp 那条一样（§4.2 的 `streamToFile`）：
 * 把两个 signal 合起来给上游，catch 里看**是哪一个**被 abort 了。
 */
export function stallGuard(
  stallMs: number,
  external?: AbortSignal,
): {
  signal: AbortSignal
  reset: () => void
  done: () => void
  stalled: () => boolean
  /** 首片之前改用另一个阈值（推理分支，v2.1-M4-7）。首片之后调它无效 */
  firstChunkStall: (ms: number) => void
  /** 第一段正文已经交出去：从此按 `stallMs` 算 */
  started: () => void
  /** 卡住发生在首片之前吗（给"推理想太久"和"写到一半卡住"分开报错用） */
  beforeFirstChunk: () => boolean
} {
  const stall = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let firstMs = stallMs
  let begun = false

  const reset = () => {
    clearTimeout(timer)
    timer = setTimeout(() => stall.abort(), begun ? stallMs : firstMs)
  }
  reset()

  return {
    signal: external ? AbortSignal.any([external, stall.signal]) : stall.signal,
    reset,
    done: () => clearTimeout(timer),
    stalled: () => stall.signal.aborted,
    firstChunkStall: (ms) => {
      if (begun) return
      firstMs = ms
      reset()
    },
    started: () => {
      if (begun) return
      begun = true
      reset()
    },
    beforeFirstChunk: () => !begun,
  }
}

/** 卡住时给的话。带上秒数，用户才知道"它等了多久才放弃" */
export function stallMessage(stallMs: number): string {
  return `供应商 ${Math.round(stallMs / 1000)} 秒没有发来新内容，已放弃。可以重新生成一次。`
}

/**
 * 这个错误值不值得重试（#28）。
 *
 * 只有两种值得：限流（等一下就好）和网络 / 5xx / 529（抖动）。
 * `LLM_AUTH`、`LLM_QUOTA`、400 这一类重试一百次也还是那样，
 * 只是让用户多等一个来回（见 lookup-service 里 `completeWithRetry` 的同款判断）。
 *
 * ⚠️ 用户取消抛的不是 `LlmError`，所以它天然落在"不重试"这一边——
 * 这一点是刻意的，别哪天改成"只要不是 AUTH 就重试"。
 */
/*
  ⚠️ `LLM_THINKING_TIMEOUT`（推理分支首片前等满 90 秒，v2.1-M4-7）**刻意不在这里**：
  重试 = 再等一个 90 秒、模型从头再推理一遍。要不要，由用户在卡片上点「重新生成」决定（Xixi 2026-11-27）。
*/
export function isRetryableStreamError(e: unknown): boolean {
  return e instanceof LlmError && (e.code === 'LLM_RATE_LIMIT' || e.code === 'LLM_NETWORK')
}

/** 这次重试前等多久。供应商说了就听它的，但不超过 {@link MAX_STREAM_RETRY_WAIT_MS} */
export function streamRetryWaitMs(e: unknown): number {
  const asked = e instanceof LlmError ? e.retryAfterMs : undefined
  if (asked === undefined || !Number.isFinite(asked) || asked <= 0) {
    return DEFAULT_STREAM_RETRY_WAIT_MS
  }
  // MAX_SINGLE_WAIT_MS（20 秒）是补标点那条路的上限；流式这条更短，
  // 因为用户正盯着一个"正在生成"的界面等着
  return Math.min(asked, MAX_STREAM_RETRY_WAIT_MS, MAX_SINGLE_WAIT_MS)
}

/**
 * 短重试包装（#28）。
 *
 * ⚠️⚠️ **只在还没 yield 过任何分片之前重试。**
 *
 * 已经出过分片再重启上游，屏幕上的文字要么被重写一遍、要么接在后面变成两段——
 * 两种都比如实报错糟。所以第一片一发出去，这一层就把自己变成透明的：
 * 之后的错误原样抛给上层，已生成的部分留在屏幕上（§6.5 的「已取消 / 出错」那条）。
 *
 * @param start 开一条新的流。会被调用 1 + retries 次（最坏情况）
 * @param sleep 注入是为了单测不用真等（默认 setTimeout）
 */
export async function* streamWithRetry(
  start: (attempt: number) => AsyncIterable<string>,
  opts: {
    retries?: number
    signal?: AbortSignal
    sleep?: (ms: number) => Promise<void>
    /** 每次重试前回调一次，给上层记日志 / 改文案用 */
    onRetry?: (waitMs: number, e: unknown) => void
  } = {},
): AsyncIterable<string> {
  const retries = opts.retries ?? STREAM_RETRY_LIMIT
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

  for (let attempt = 0; ; attempt++) {
    let emitted = false
    try {
      for await (const chunk of start(attempt)) {
        emitted = true
        yield chunk
      }
      return
    } catch (e) {
      // 出过分片 / 用户取消 / 这个错不值得重试 / 次数用完 —— 四种都是如实抛出
      if (emitted || opts.signal?.aborted || !isRetryableStreamError(e) || attempt >= retries) {
        throw e
      }
      const waitMs = streamRetryWaitMs(e)
      opts.onRetry?.(waitMs, e)
      await sleep(waitMs)
      if (opts.signal?.aborted) throw e
    }
  }
}

/**
 * 把一条流收成一整段文本。
 *
 * 给"不关心过程"的调用方用（比如将来的批量 / 对账脚本）。
 * 界面那条路**不走它**——那条要的正是过程。
 */
export async function collectStream(
  provider: LlmProvider,
  req: LlmRequest,
  opts: LlmStreamOptions = {},
): Promise<string> {
  let text = ''
  for await (const chunk of provider.stream(req, opts)) text += chunk
  return text
}
