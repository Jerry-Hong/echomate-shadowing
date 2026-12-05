import { hasOwnPunctuation } from '@shared/punctuation-rule'
import { DEFAULT_SHADOW_CONFIG, shadowSignature } from '@shared/shadow-config'
import type { CaptionsResponse, Cue, ShadowConfig, Transcript } from '@shared/types'
import { parseVideoId } from '@shared/youtube'
import { CaptionsError } from './captions'
import type { CaptionsSource } from './captions-source'
import type { Db } from './db'
import { punctuateCues, type LlmProviderFactory } from './punctuation-service'
import { segment } from './segmenter'
import { findCaptions, findSegmentSig, saveCaptions, touchVideo } from './videos'

/**
 * 这一次要不要调模型补标点（v2-M0 §2.2，BACKLOG #5）。
 *
 * 老判据只看 `source === 'auto'`。那建立在「人工字幕自带标点、ASR 通篇没有」
 * 这个假设上，而 YouTube 新版 ASR 已经把它打破了：自动字幕也带标点，
 * 照旧补一遍不但白花钱，模型还更容易在已有标点的文本上改写原词——
 * 实测某视频对齐率掉到 33%、整段被 `LLM_BAD_OUTPUT` 弃用，**反而不如不补**。
 *
 * `force`（界面上的「补标点」按钮）照旧绕过这一判断：用户明知道字幕带标点
 * 还想让模型再补一次，那是他的选择，不拦。
 */
function needsPunctuation(
  source: 'manual' | 'auto',
  cues: Cue[],
  force: boolean | undefined,
): boolean {
  if (source !== 'auto') return false
  return force === true || !hasOwnPunctuation(cues)
}

/**
 * 「查缓存 → 没有就抓 → 预处理 → 存库」这一段。
 * 刻意不 import electron：这样它能被单元测试直接驱动，
 * 缓存命中这种事不必靠跑一整个 E2E 才发现坏了。
 *
 * @param options.createProvider 补标点用的 LLM 工厂。传 null / 不传 = 不补，
 *   自动字幕直接走「停顿 + 词数」断句（离线、没配 key 时就是这条路）。
 * @param options.repunctuate 命中缓存也要重补标点，并绕开标点缓存。
 *   界面上的「重新处理」走这条；不重抓字幕（那是 refresh 的事，更慢更贵）。
 * @param options.shadow 设置页里的断句参数。不传就是默认值（老调用方、单测）。
 */
export async function fetchCaptionsCached(
  db: Db,
  source: CaptionsSource,
  url: string,
  options: {
    refresh?: boolean
    repunctuate?: boolean
    now?: number
    createProvider?: LlmProviderFactory | null
    shadow?: ShadowConfig
  } = {},
): Promise<CaptionsResponse> {
  const videoId = parseVideoId(url)
  if (!videoId) {
    return { ok: false, error: { code: 'BAD_URL', message: '这不像一个 YouTube 视频链接' } }
  }

  const shadow = options.shadow ?? DEFAULT_SHADOW_CONFIG
  const sig = shadowSignature(shadow)

  /**
   * 这个函数**唯一的出口**（v2-M2 §4A.3）。成功就记一次"打开了这个视频"，
   * 视频库据此排序。
   *
   * 每一条 return 都从这里走，是因为"加载视频"有三条路而它们很容易漏：
   * 新抓、缓存命中后补课、以及**缓存命中且什么都不用补**那条——
   * 最后这条在 upgradeCached 里是个提前 return、一个字都不落库，
   * 而它恰恰是最常见的"打开一个老视频"。漏掉它的表现是
   * "天天看的视频在列表里一直沉在底下"，没有任何报错指向这里。
   *
   * 失败（ok: false）不算打开过：没抓到字幕的视频进不了库，也不该冒泡到列表顶上。
   */
  const opened = (res: CaptionsResponse): CaptionsResponse => {
    if (res.ok) touchVideo(db, videoId, options.now ?? Date.now())
    return res
  }

  if (!options.refresh) {
    const cached = findCaptions(db, videoId)
    if (cached) return opened(await upgradeCached(db, videoId, cached, { ...options, shadow, sig }))
  }

  try {
    const fetched = await source.fetch(url)

    // 要不要补标点，看**内容有没有标点**，不是只看来源（v2-M0 §2.2）。
    //   已经有标点的 → 原样交给断句，一次模型都不碰
    //   通篇没标点的 → 先补标点，断句才有"句末"这个最强的边界信号
    // 补不了（没配 LLM / 调不通 / 模型跑飞）时 punctuateCues 原样还回来，
    // 断句自动退回由停顿切分，功能不挂。
    const prepared = needsPunctuation(fetched.source, fetched.cues, options.repunctuate)
      ? await punctuateCues(db, options.createProvider ?? null, videoId, fetched.cues, {
          now: options.now,
          force: options.repunctuate,
        })
      : { cues: fetched.cues, punctuated: false, error: null }

    // 存的 key 必须和上面查的 key 是同一个。
    // 抓取实现返回什么都不重要——这里统一归一化，让「存」和「查」
    // 结构上不可能分叉。分叉的后果很隐蔽：数据全对，但缓存永远不命中。
    //
    // 断句也在这里做：抓取实现只管产出 cues，加工成跟读单元是服务层的事。
    // 注意断句跑在**补完标点的** cues 上，规则本身一行没改。
    const result: Transcript = {
      ...fetched,
      video: { ...fetched.video, videoId },
      cues: prepared.cues,
      punctuated: prepared.punctuated,
      punctuationError: prepared.error,
      // 断句只有一条路（R1/R2/R3）：补上标点的走 R1/R2，没补上的整段落到 R3
      // 由真实停顿切开。不再按 punctuated 分岔。
      units: segment(prepared.cues, shadow),
    }

    // 指纹跟着单元一起存。下次打开时才能判断"这份单元还是不是当前参数切的"。
    saveCaptions(db, result, options.now ?? Date.now(), sig)
    return opened({ ok: true, result, cached: false })
  } catch (e: unknown) {
    if (e instanceof CaptionsError) return opened({ ok: false, error: e.toAppError() })
    return opened({
      ok: false,
      error: { code: 'UNKNOWN', message: e instanceof Error ? e.message : String(e) },
    })
  }
}

/**
 * 缓存命中时的**补课**。库里这份可能欠两笔账，各自独立：
 *
 * 1. 欠一次标点还原。缓存命中原先是直接 return 的，于是
 *    「补标点功能上线前就抓过的视频」→ 库里 punctuated = 0
 *    → 之后无论用户怎么配 key、怎么重新加载，都永远走不到补标点那一步。
 *    真机上报出来的就是这个：「未补标点」+「读自本地库」，而且重载多少次都一样。
 *
 * 2. 单元是用**旧的断句参数**切的（M8）。同一个坑的另一面：用户在设置页
 *    把 maxWords 从 16 调到 8，回到看过的视频，读到的还是 16 词的老单元，
 *    界面上没有任何迹象说明"你看到的不是当前设置的结果"。
 *
 * 两笔都只动加工结果、**不重抓字幕**：字幕本身没过期，重抓一遍既慢又可能触发限流。
 */
async function upgradeCached(
  db: Db,
  videoId: string,
  cached: Transcript,
  options: {
    repunctuate?: boolean
    now?: number
    createProvider?: LlmProviderFactory | null
    shadow: ShadowConfig
    sig: string
  },
): Promise<CaptionsResponse> {
  /**
   * 人工字幕本来就不需要；已经补过的也不再动（除非显式要求重新处理）。
   *
   * v2-M0 多一道：**库里这份本身就带标点**的也不补。
   * 这条专治"补标点上线前抓的、而且本来就带标点"的老视频——
   * 它们库里 `punctuated = 0`，于是每次打开都会被送去补一遍。
   */
  const shouldPunctuate =
    (options.repunctuate === true || !cached.punctuated) &&
    needsPunctuation(cached.source, cached.cues, options.repunctuate)
  // 老库里 segment_sig 是 NULL，一定不等于当前指纹 → 第一次打开就会重切一次。
  // 这是对的：那些单元确实不知道是什么参数切的。
  const needsResegment = findSegmentSig(db, videoId) !== options.sig

  /** 用当前规则重切一份，并把指纹一起落库 */
  const resegmented = (base: Transcript): Transcript => ({
    ...base,
    units: segment(base.cues, options.shadow),
  })
  const persist = (result: Transcript): CaptionsResponse => {
    saveCaptions(db, result, options.now ?? Date.now(), options.sig)
    return { ok: true, result, cached: true }
  }

  if (!shouldPunctuate) {
    if (!needsResegment) return { ok: true, result: cached, cached: true }
    // 只是参数变了。标点不用重补（那要花钱调模型），拿库里的 cues 直接重切。
    return persist(resegmented(cached))
  }

  const prepared = await punctuateCues(db, options.createProvider ?? null, videoId, cached.cues, {
    now: options.now,
    force: options.repunctuate,
  })

  if (!prepared.punctuated) {
    // 补不上就照旧端出缓存，但把原因带上——界面得说得出"为什么还是没标点"。
    //
    // ⚠️ 标点补不上，不等于断句参数也不用管：这两件事是独立的。
    // 早先这里直接 return 掉，结果"没配 key 的用户改了断句参数"完全不生效，
    // 而界面给出的原因写的是标点——指向一个毫不相干的地方。
    const withError = { ...cached, punctuationError: prepared.error }
    if (!needsResegment) return { ok: true, result: withError, cached: true }
    // punctuationError 不入库（它描述的是"这一次"），saveCaptions 本来也不存它
    return persist(resegmented(withError))
  }

  // 落回库里，否则下次打开又得补一遍
  return persist(
    resegmented({ ...cached, cues: prepared.cues, punctuated: true, punctuationError: null }),
  )
}
