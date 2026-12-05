/**
 * 「在这个视频里」要的上下文：原句前后各几句（v2.1-M4-5，TDD §7.5）。
 *
 * 两个函数，分别给两个进程：
 *   · `neighborsOf` —— 渲染进程从字幕的 units 里**取**；
 *   · `sanitizeNeighbors` —— 主进程把渲染进程传来的东西**再清一遍**（入参不完全可信，
 *     而它会原样拼进提示词、发出境）。
 *
 * ⚠️ 不入库、不进缓存键：库里已经存了标题和原句（`ai_explains.video_title / context`），
 * 前后句只影响这一次生成。命中缓存时界面那句「这段讲解来自视频《XXX》中的这句」
 * 已经把"它是在别的上下文里生成的"说清楚了（§6.7）。
 */

/** 前后各取几句（Xixi 2026-11-13 定：少于 2 句判断不出语气，多一句约 30~50 token） */
export const NEIGHBOR_COUNT = 2

/** 每句最多多少字（Xixi 2026-11-24 定）。ASR 断出来的"一句"偶尔很长，不截的话一句顶十句的钱 */
export const NEIGHBOR_MAX_CHARS = 200

export interface Neighbors {
  /** 原句之前的，按时间顺序（离原句远的在前） */
  before: string[]
  /** 原句之后的，按时间顺序（离原句近的在前） */
  after: string[]
}

export const NO_NEIGHBORS: Neighbors = { before: [], after: [] }

/**
 * 从字幕里取原句前后各 `NEIGHBOR_COUNT` 句。
 *
 * @param texts 字幕每一句的**原文**（units[i].text）——⚠️ 不是屏幕上被遮盖之后的样子：
 *   遮盖只管显示，模型要靠完整上下文判断语气（同 LookupCard 里 context 的处理）
 * @param index 原句在 texts 里的下标。-1 = 不是从字幕里划的（搜索框），一句都不给
 * @param term 用户选中的内容。选中跨了句时，**已经被选中内容包含的那句**不再当前后句发，
 *   免得同一句话在请求里出现两遍（Xixi 2026-11-24 同意）
 */
export function neighborsOf(texts: readonly string[], index: number, term: string): Neighbors {
  if (!Number.isInteger(index) || index < 0 || index >= texts.length) return NO_NEIGHBORS
  const selected = normalize(term)
  const keep = (t: string | undefined): t is string => {
    if (t === undefined) return false
    const n = normalize(t)
    return n !== '' && !(selected !== '' && selected.includes(n))
  }
  const before = texts.slice(Math.max(0, index - NEIGHBOR_COUNT), index).filter(keep)
  const after = texts.slice(index + 1, index + 1 + NEIGHBOR_COUNT).filter(keep)
  return { before, after }
}

/**
 * 主进程侧的清理。拼进提示词之前的最后一道：
 *   · 形状不对（不是对象 / 不是字符串数组）→ 整个当没有；
 *   · 每边最多 `NEIGHBOR_COUNT` 句——`before` 留**离原句最近的**那几句（末尾），`after` 留开头；
 *   · 每句去首尾空白、空句丢掉、超过 `NEIGHBOR_MAX_CHARS` 按字符截断并加「…」。
 */
export function sanitizeNeighbors(raw: unknown): Neighbors {
  if (!raw || typeof raw !== 'object') return NO_NEIGHBORS
  const r = raw as { before?: unknown; after?: unknown }
  const clean = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(clip).filter(Boolean) : []
  const before = clean(r.before)
  const after = clean(r.after)
  return {
    before: before.slice(Math.max(0, before.length - NEIGHBOR_COUNT)),
    after: after.slice(0, NEIGHBOR_COUNT),
  }
}

function clip(s: string): string {
  const t = s.trim()
  const chars = Array.from(t)
  return chars.length <= NEIGHBOR_MAX_CHARS ? t : `${chars.slice(0, NEIGHBOR_MAX_CHARS).join('').trimEnd()}…`
}

/** 比"是不是同一句"时用：大小写、空白、弯撇号都不算差别 */
function normalize(s: string): string {
  return s.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase()
}

// ---------------------------------------------------------------------------
// 最近收藏的词（v2.1-M4-6，TDD §7.3）
// ---------------------------------------------------------------------------

/** 附几条（Xixi 2026-11-13 定：只给词条、不带释义，约 60~120 token） */
export const RECENT_VOCAB_COUNT = 20

/** 每条最多多少字符。词组够用；防的是异常长的条目把这一行撑开 */
export const RECENT_VOCAB_MAX_CHARS = 40

/**
 * 拼进提示词之前的清理（主进程侧）：
 *   · 不是字符串数组 → 当没有；
 *   · 每条去首尾空白、空的丢掉、**含换行的整条丢掉**（这一段是一行逗号分隔，
 *     换行会把格式撑开，让模型把后半截读成别的段落）；
 *   · 超过 `RECENT_VOCAB_MAX_CHARS` 截断加「…」；最多 `RECENT_VOCAB_COUNT` 条（保留前面 = 最新的）。
 */
export function sanitizeRecentVocab(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((x): x is string => typeof x === 'string')
    .map((t) => t.trim())
    .filter((t) => t !== '' && !/[\r\n]/.test(t))
    .map((t) => {
      const chars = Array.from(t)
      return chars.length <= RECENT_VOCAB_MAX_CHARS
        ? t
        : `${chars.slice(0, RECENT_VOCAB_MAX_CHARS).join('').trimEnd()}…`
    })
    .slice(0, RECENT_VOCAB_COUNT)
}
