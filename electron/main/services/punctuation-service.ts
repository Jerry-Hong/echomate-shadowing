import { createHash } from 'node:crypto'
import type { AppError, Cue } from '@shared/types'
import type { Db } from './db'
import {
  buildPunctuationUser,
  PUNCTUATION_RETRY_NOTE,
  PUNCTUATION_SYSTEM,
} from './llm/prompt'
import { LlmError, MAX_SINGLE_WAIT_MS, type LlmProvider } from './llm/types'
import {
  alignWords,
  applyPunctuation,
  chunkWords,
  cuesToPlainText,
  normalizePunctuatedText,
} from './punctuation'
import { findPunctuation, savePunctuation } from './videos'

/**
 * 自动字幕(ASR)的标点还原。
 *
 * 和 captions-service / lookup-service 一样刻意不 import electron——
 * 这一层可以完整单测，IPC 只负责接线。
 *
 * 贯穿全文件的一条原则：**这是锦上添花，不是必需品**。
 * 没配 LLM、调不通、模型跑飞，一律安静地回退到原始 cues，
 * 让「停顿 + 词数」断句照常工作。字幕本身绝不能因为补标点失败而打不开。
 */

/** 延迟创建 provider。没配 LLM 时这个工厂会抛 LlmError，正好当成"不补" */
export type LlmProviderFactory = () => LlmProvider

export interface PunctuationOptions {
  /** 一次喂给模型多少词。整篇几千词一次喂不下，也超出多数模型的稳定输出长度 */
  chunkSize: number
  maxTokens: number
  /** 同时在飞的块数。一段 20 分钟的演讲约 20 块，串行要等好几分钟 */
  concurrency: number
  /** 对上的原词低于这个比例，判定这次输出整个不可信 */
  minCoverage: number
  /**
   * 一块最多问几次。
   * 模型被截断时会接着没补完的地方继续问，所以一块可能要问不止一次。
   */
  maxAttemptsPerChunk: number
  /**
   * 模型覆盖到的那一段里，至少要有这么高比例的词真的对得上，
   * 才认这一段。低于它说明模型在瞎写，不是被截断。
   */
  minPrefixQuality: number
  /**
   * 被限流时**整段**最多累计等多久。超了就放弃剩下的块（v2-M0 §2.4）。
   *
   * 有这个上限，"限流重试"才不会变成"界面上一直转圈"。
   * 它是**累计**的、所有 worker 共用一本账：三个 worker 各等 20 秒
   * 也只能花掉这 60 秒，不会变成 180 秒。
   */
  maxRateLimitWaitMs: number
  /**
   * 等待实现。**可注入**——否则"一直 429 直到上限"那条用例要真跑 60 秒。
   *
   * 注意额度是按**请求的等待毫秒数**记账的，不读时钟：
   * 测试传一个只记录时长、立刻 resolve 的假货就能完全确定地验完整条路径，
   * 不需要假时钟，也没有时序 flake。
   */
  sleep(ms: number): Promise<void>
}

export const PUNCTUATION_DEFAULTS: PunctuationOptions = {
  /**
   * 120 词而不是 320。
   *
   * 实测 gpt-4o 处理 320 词时，输出到一半会被 content_filter 掐断
   * （finish_reason=content_filter，completion_tokens 才 311，离 max_tokens 差得远）。
   * 长篇逐字转写本来就容易误触过滤器，块越大越容易在中途被打断。
   * 块小了请求数会变多，但每次都能完整跑完，总体反而更快更稳。
   */
  chunkSize: 120,
  maxTokens: 2048,
  concurrency: 3,
  minCoverage: 0.7,
  maxAttemptsPerChunk: 3,
  minPrefixQuality: 0.6,
  maxRateLimitWaitMs: 60_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/** 被限流后第一次等多久，之后翻倍（上限见 MAX_SINGLE_WAIT_MS） */
const RATE_LIMIT_BACKOFF_START_MS = 1_000

/**
 * 这一类错误重试没有意义：拿同一把坏 key 去打第二块、第三块，
 * 只会让用户多等 N 个超时，最后还是同一个结果。立刻整段放弃。
 *
 * ⚠️ `LLM_RATE_LIMIT` **不在这里**（v2-M0 §2.4 改）。它原先被当成致命错误，
 * 于是 2026-10-02 那次：一块 429，整篇标点全丢。而限流是**暂时的**，
 * 等一下就恢复——现在改成退避重试，见 `withRateLimitRetry`。
 *
 * `LLM_QUOTA` 接替它坐进这个名单：余额用完等多久都一样。
 */
function isFatal(e: unknown): boolean {
  return (
    e instanceof LlmError &&
    (e.code === 'NO_LLM_KEY' || e.code === 'LLM_AUTH' || e.code === 'LLM_QUOTA')
  )
}

function isRateLimit(e: unknown): e is LlmError {
  return e instanceof LlmError && e.code === 'LLM_RATE_LIMIT'
}

/**
 * 整段共用的限流账本。
 *
 * 三个 worker 共用**一本**账，所以"总共等 60 秒"是真的 60 秒，
 * 而不是每个 worker 各等 60 秒。
 */
class RateLimitBudget {
  private spentMs = 0
  /** 有没有哪一块是**因为限流**才放弃的。决定这次结果能不能入缓存 */
  hit = false

  constructor(private readonly totalMs: number) {}

  /**
   * 这次该等多久。返回 null = 额度不够了，别等了。
   *
   * 注意是"**所需等待超过剩余额度就直接放弃**"，不是"截断到剩余额度再试"：
   * 服务端说要等 10 分钟时，等 20 秒再去碰必然还是被拒，
   * 白白多发一个请求、还把限流续命。
   */
  next(retryAfterMs: number | undefined, attempt: number): number | null {
    const asked = retryAfterMs ?? RATE_LIMIT_BACKOFF_START_MS * 2 ** attempt
    const want = Math.min(asked, MAX_SINGLE_WAIT_MS)

    if (this.spentMs + want > this.totalMs) return null
    this.spentMs += want
    return want
  }
}

/**
 * 模型这次回答，从头覆盖到了第几个原词、覆盖得好不好。
 *
 * 为什么要按"覆盖到哪里"而不是"整块行不行"来判：
 * 实测 gpt-4o 会在输出到一半时被 content_filter 掐断，掐断之前那一段
 * **完全正确**。整块判废就等于把已经补好、已经花过钱的那一半也扔掉，
 * 而且重问一次很可能在同一个地方又被掐断——原来 8 块全军覆没就是这么来的。
 */
interface ChunkTake {
  /** 采纳的文本（已经去掉噪声词、带上标点） */
  text: string
  /** 覆盖到原词的前几个。0 表示这次什么都没采纳 */
  covered: number
}

function takeFrom(words: string[], punctuated: string, minPrefixQuality: number): ChunkTake {
  const out = punctuated.split(/\s+/).filter(Boolean)
  if (out.length === 0) return { text: '', covered: 0 }

  const { texts, trace } = alignWords(words, out)

  // 模型真正处理到的位置：最后一个不是 tail-unmatched 的原词。
  // 再往后是它根本没来得及输出的部分，留给下一轮。
  let last = -1
  for (const step of trace) {
    if (step.kind !== 'tail-unmatched') last = Math.max(last, step.index)
  }
  if (last < 0) return { text: '', covered: 0 }

  // 这一段里真的对上的比例。太低说明模型在瞎写，不是被截断——
  // 那就一个字都不采纳，宁可这块没标点。
  const prefix = trace.filter((s) => s.index <= last)
  const good = prefix.filter((s) => s.kind === 'match' || s.kind === 'skipped-insert').length
  if (good / prefix.length < minPrefixQuality) return { text: '', covered: 0 }

  return {
    text: texts
      .slice(0, last + 1)
      .filter((t): t is string => t !== null)
      .join(' '),
    covered: last + 1,
  }
}

/**
 * 补一块的标点。
 *
 * 被截断时**接着没补完的地方继续问**，而不是整块重来——
 * 重来只会在同一个地方再被掐一次，而且已经补好的那半截白花钱。
 * 问满次数还没补完的，剩下的原词原样接上：宁可这几句没标点，也不能少词。
 */
async function punctuateChunk(
  provider: LlmProvider,
  chunk: string[],
  opt: PunctuationOptions,
): Promise<{ text: string; covered: number }> {
  const parts: string[] = []
  let pos = 0

  for (let attempt = 0; attempt < opt.maxAttemptsPerChunk && pos < chunk.length; attempt++) {
    const rest = chunk.slice(pos)
    // format: 'text' 不是可选的修饰——补标点要的是纯文本，
    // 走默认的 JSON 模式会被 OpenAI 直接 400（见 LlmRequest.format 的说明）。
    const system = attempt === 0 ? PUNCTUATION_SYSTEM : PUNCTUATION_SYSTEM + PUNCTUATION_RETRY_NOTE

    let raw: string
    try {
      raw = await provider.complete({
        system,
        user: buildPunctuationUser(rest.join(' ')),
        maxTokens: opt.maxTokens,
        format: 'text',
        /**
         * **补标点这条路由我们自己重试**，provider 别插手（v2-M0 §2.4）。
         *
         * Anthropic 的 SDK 默认 `maxRetries: 2` 且对 429 无条件重试，
         * 和外层的退避一叠加就是单块十几个请求——正好在被限流时火上浇油。
         * 更要命的是它那次 sleep 在 SDK 内部，外层那本 60 秒的账看不见。
         */
        providerRetries: 0,
      })
    } catch (e) {
      // key 不对 / 额度用完：换个说法再问也是白搭，直接往上抛。
      // 被限流也要往上抛——交给外层退避重试，**它才看得到整段的等待额度**。
      // （这里 break 掉的话，429 会被当成"这块补不了"，退避逻辑一次都走不到。）
      if (isFatal(e) || isRateLimit(e)) throw e
      break
    }

    const take = takeFrom(rest, normalizePunctuatedText(raw), opt.minPrefixQuality)
    // 这一轮一个词都没推进（模型答非所问）。不 break——下一轮会带上
    // 措辞更死板的 RETRY_NOTE 再问一次，那正是它存在的意义。
    // 轮数本身有上限，不会空转下去。
    if (take.covered === 0) continue

    parts.push(take.text)
    pos += take.covered
  }

  if (pos === 0) {
    throw new LlmError('LLM_BAD_OUTPUT', '模型没有按要求返回补标点后的文本。')
  }
  // 没补完的尾巴原样接上，词一个都不能少
  if (pos < chunk.length) parts.push(chunk.slice(pos).join(' '))

  return { text: parts.join('\n'), covered: pos / chunk.length }
}

export interface RestoreResult {
  /** 补好标点的全文，一句一行 */
  text: string
  /** 至少补上了一部分的块数。为 0 表示整篇都在用原文顶着，等于没补 */
  succeeded: number
  total: number
  /**
   * 真正补到标点的词占全文的比例 0~1。
   *
   * 比"成功块数"诚实得多：一块只补了前 20% 也算"成功"，
   * 光看块数会以为一切正常，实际上整篇八成还是没标点。
   */
  covered: number
  /**
   * 有没有哪一块是**因为限流**才没补成的（v2-M0 §2.4）。
   *
   * 它和"模型输出不对"必须分开：后者不是暂时状态，半成品值得留下；
   * 限流是暂时的，留下半成品等于把一次网络状况**永久固化**。
   */
  rateLimited: boolean
}

/**
 * 把一整篇 ASR 原文补上标点。
 *
 * 单块失败**不**让整篇失败：用这块的原文顶上去，其余块照常补。
 * 一次网络抖动不该让整篇文章都没有标点。
 *
 * @throws LlmError key 不对 / 被限流这类重试无意义的错误，整段放弃
 */
export async function restorePunctuatedText(
  provider: LlmProvider,
  plain: string,
  options: Partial<PunctuationOptions> = {},
): Promise<RestoreResult> {
  const opt = { ...PUNCTUATION_DEFAULTS, ...options }

  const words = plain.split(/\s+/).filter(Boolean)
  if (words.length === 0) return { text: '', succeeded: 0, total: 0, covered: 0, rateLimited: false }

  const chunks = chunkWords(words, opt.chunkSize)
  const out: string[] = new Array(chunks.length).fill('')
  const coveredWords: number[] = new Array(chunks.length).fill(0)

  let fatal: unknown = null
  let next = 0
  const budget = new RateLimitBudget(opt.maxRateLimitWaitMs)

  const started = Math.max(1, Math.min(opt.concurrency, chunks.length))
  /**
   * 还允许几个 worker 在跑。第一次碰到 429 就降到 1（v2-M0 §2.4）。
   *
   * 三个并发正是把每分钟 token 额度一口气打满的原因，降下来才有可能恢复。
   */
  let limit = started

  /**
   * 限流就等一下再来，**重试次数单独算**——不占 `maxAttemptsPerChunk`。
   * 那个额度是给"模型输出不对"用的，被限流又不是模型的错，
   * 让它们共用一本账，会出现"被限流两次之后，这块连一次像样的尝试机会都没有"。
   */
  const withRateLimitRetry = async (idx: number) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await punctuateChunk(provider, chunks[idx], opt)
      } catch (e) {
        if (!isRateLimit(e)) throw e

        // 已经撞上限流了，别再用三个并发接着撞
        limit = 1

        const wait = budget.next(e.retryAfterMs, attempt)
        if (wait === null) {
          // 额度耗尽。标记一下：这次结果**不许入缓存**（见 punctuateCues）
          budget.hit = true
          throw e
        }
        await opt.sleep(wait)
      }
    }
  }

  const worker = async (id: number): Promise<void> => {
    while (fatal === null) {
      /**
       * 降并发后多余的 worker 在这里退场。
       *
       * 退的是**下一轮**，不是当前这次请求——已经发出去的取消不掉
       * （服务端早就收到了），硬断只会让那块白跑。
       * 不会死锁：每个 worker 要么 return、要么继续抢 index，
       * `Promise.all` 必然收敛。
       */
      if (id >= limit) return

      const idx = next++
      if (idx >= chunks.length) return

      try {
        const done = await withRateLimitRetry(idx)
        out[idx] = done.text
        coveredWords[idx] = Math.round(done.covered * chunks[idx].length)
      } catch (e) {
        if (isFatal(e)) {
          fatal ??= e
          return
        }
        // 这一块补不了，用原文顶上：位置对得上，只是这几句没有标点
        out[idx] = chunks[idx].join(' ')
      }
    }
  }

  await Promise.all(Array.from({ length: started }, (_, id) => worker(id)))
  if (fatal !== null) throw fatal

  const covered = coveredWords.reduce((a, b) => a + b, 0)
  return {
    text: out.join('\n'),
    succeeded: coveredWords.filter((n) => n > 0).length,
    total: chunks.length,
    covered: covered / words.length,
    rateLimited: budget.hit,
  }
}

export interface PunctuateResult {
  cues: Cue[]
  /** 是否真的补上了标点。false 表示调用方拿到的就是传进来的那份 cues */
  punctuated: boolean
  /**
   * 没补上的原因；补上了就是 null。
   *
   * 回退必须是**安静的**（不让抓字幕失败），但不能是**沉默的**：
   * 「未补标点」这四个字既可能是没配 key，也可能是 key 写错了，
   * 还可能是模型把词改花了——不说清楚，用户只能挨个试。
   */
  error: AppError | null
}

/** ASR 原文的指纹。视频被重新转写过时，旧标点贴回新原文只会对不上 */
function hashOf(plain: string): string {
  return createHash('sha1').update(plain).digest('hex')
}

/** 把各种失败归一成一条"为什么没补"，顺带保证 key 永远不会混进 message */
function toError(e: unknown, fallback: string): AppError {
  if (e instanceof LlmError) return e.toAppError()
  return { code: 'UNKNOWN', message: fallback }
}

/**
 * 给一个视频的自动字幕补标点，结果按视频缓存进库——**同一个视频只补一次**。
 *
 * @param createProvider 传 null 表示"这次不补"（没配 LLM、或被显式关掉）。
 *   传工厂而不是实例：命中缓存时根本不会走到建 provider 这一步。
 * @param options.force 连标点缓存一起绕开，强制重补。
 *   换了模型、或上次补出来的结果不理想时，这是唯一的出路（界面上的「重新处理」）。
 */
export async function punctuateCues(
  db: Db,
  createProvider: LlmProviderFactory | null,
  videoId: string,
  cues: Cue[],
  options: { now?: number; force?: boolean } & Partial<PunctuationOptions> = {},
): Promise<PunctuateResult> {
  const opt = { ...PUNCTUATION_DEFAULTS, ...options }

  const plain = cuesToPlainText(cues)
  if (!plain.trim()) {
    return { cues, punctuated: false, error: { code: 'NO_CAPTIONS', message: '没有可补标点的文本。' } }
  }

  const hash = hashOf(plain)

  if (!options.force) {
    const cached = findPunctuation(db, videoId)
    if (cached && cached.sourceHash === hash) {
      return finish(cues, cached.text, opt.minCoverage)
    }
  }

  if (!createProvider) {
    return {
      cues,
      punctuated: false,
      error: {
        code: 'NO_LLM_KEY',
        message: '还没配 LLM，自动字幕这次按「停顿 + 词数」断句。打开右上角「设置」填好供应商和 key 再试。',
      },
    }
  }

  let provider: LlmProvider
  try {
    provider = createProvider()
  } catch (e) {
    // 没配 key / 配置不全。补标点是可选增强，这里不该把抓字幕整个搞失败。
    return { cues, punctuated: false, error: toError(e, '建立 LLM 连接失败。') }
  }

  let restored: RestoreResult
  try {
    restored = await restorePunctuatedText(provider, plain, opt)
  } catch (e) {
    return { cues, punctuated: false, error: toError(e, '补标点失败。') }
  }

  /**
   * **限流留下的半成品一律丢掉**（v2-M0 §2.4）。
   *
   * 和"模型输出不对"必须区别对待：那不是暂时状态，10 块成了 8 块、
   * 覆盖率 80% 的半成品值得留下（下面 finish 那条路就是这么做的）。
   * 限流是**暂时**的——留下半成品等于把一次网络状况永久固化：
   * 这个视频从此显示"已补标点"，而后半截永远没有标点，再也不会重试。
   *
   * ⚠️ 这里必须返回**原始 cues**，不能返回补了一半的那份。
   * 不然那份半成品会被 `saveCaptions` 写进 cues 表，而 v2-M0 §2.2 新加的
   * `hasOwnPunctuation` 一看标点密度够了，**以后永远跳过补标点**——
   * "限流一次，这个视频再也补不上"，而且界面上没有任何迹象。
   */
  if (restored.rateLimited) {
    return {
      cues,
      punctuated: false,
      error: {
        code: 'LLM_RATE_LIMIT',
        message: '补标点因供应商限流没能完成，稍后点「补标点」重试。',
      },
    }
  }

  // 一块都没补成（整篇都是原文顶上的）就当这次没补，别把它写进缓存——
  // 写进去等于把"失败"永久化，下次连重试的机会都没有。
  if (restored.succeeded === 0) {
    return {
      cues,
      punctuated: false,
      error: {
        code: 'LLM_BAD_OUTPUT',
        message: `模型没能按要求补标点（${restored.total} 块全部不可用）。换个模型再试试。`,
      },
    }
  }

  const result = finish(cues, restored.text, opt.minCoverage)
  if (!result.punctuated) return result

  savePunctuation(db, videoId, {
    sourceHash: hash,
    text: restored.text,
    model: provider.model,
    createdAt: options.now ?? Date.now(),
  })

  return result
}

/** 贴回去 + 守住最后一道关：对不上原词太多就整段回退 */
function finish(cues: Cue[], text: string, minCoverage: number): PunctuateResult {
  const applied = applyPunctuation(cues, text)
  if (applied.coverage < minCoverage) {
    return {
      cues,
      punctuated: false,
      error: {
        code: 'LLM_BAD_OUTPUT',
        message: `模型改动了太多原词（只有 ${Math.round(applied.coverage * 100)}% 对得上），这次的结果整段弃用。`,
      },
    }
  }
  return { cues: applied.cues, punctuated: true, error: null }
}
