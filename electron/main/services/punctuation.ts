import { endsSentence } from '@shared/punctuation-rule'
import type { Cue, WordTiming } from '@shared/types'

/**
 * ASR 标点还原的**纯**部分（无 IO、无 electron，全部可单测）。
 *
 * 为什么不能直接用模型还回来的文本当字幕：断句整个建立在词级时间之上
 * （见 segmenter.ts），而时间戳只有原始字幕里有，模型只会还文本。
 * 所以这一层做的是**对齐**——逐词把带标点的写法覆盖回原词，时间一毫秒不动。
 *
 * 对齐必须容错。模型再怎么被要求"别改词"，实际输出里仍然会有：
 *   - 删掉的词（非语音标记、uh/um、重复的口吃）——这是我们要的，丢掉它们
 *   - 多出来的词（顺手补了个主语）——**绝不能**插进词流，它没有时间戳，
 *     插进去会让它后面所有词的时间整体错位
 *   - 改掉的词（把听错的词"纠正"了）——保留原词，我们不接受它改写原文
 * 对不上的比例太高时（coverage 很低）说明这次输出整个不可信，上层直接回退。
 */

/** 纯非语音标记：[Music] / [Applause] / (Laughter)。和 segmenter.toTokens 用的是同一条规则 */
const NON_SPEECH = /^[[(][^\])]*[\])]$/

export function isNonSpeech(text: string): boolean {
  return NON_SPEECH.test(text.trim())
}

/**
 * 对齐用的归一化：只留字母数字并小写。
 *
 * 撇号也去掉——模型很爱把 "dont" 写成 "don't"，那是补标点不是改词，
 * 不能因为这个就判定对不上。归一化成空串的（纯符号）一律不参与匹配。
 */
export function normalizeWord(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '')
}


// ---------------------------------------------------------------------------
// 摊平 / 分块：喂给模型之前的准备
// ---------------------------------------------------------------------------

/**
 * 把 cues 摊平成一串纯文本，喂给模型。
 *
 * 非语音标记在这里就剔掉：它们不是话，留着只会让模型多做一件事，
 * 而模型多做一件事就多一分把词也顺手改了的风险。
 */
export function cuesToPlainText(cues: Cue[]): string {
  return slotsOf(cues)
    .map((s) => s.text)
    .join(' ')
}

/** 按词数切块。整篇几千词一次喂不下，也超出多数模型的稳定输出长度 */
export function chunkWords(words: string[], size: number): string[][] {
  const out: string[][] = []
  for (let i = 0; i < words.length; i += Math.max(1, size)) {
    out.push(words.slice(i, i + Math.max(1, size)))
  }
  return out
}

// ---------------------------------------------------------------------------
// 模型输出的规整
// ---------------------------------------------------------------------------

/** 模型爱加的列表前缀：`1. ` / `1) ` / `- ` / `* ` */
const LIST_PREFIX = /^\s*(?:\d+[.)]\s+|[-*•]\s+)/

/**
 * 把模型输出规整成"一句一行"的纯文本。
 *
 * 模型很爱加东西：```围栏、"好的，这是结果："、行号。
 * 另外**换行本身就是边界信号**——模型判断这里是句子结束才换的行，
 * 所以没有句末标点的行补一个句号，别把这个信号丢了。
 *
 * 最后一行不补：它多半是被分块从中间切断的半句，补上等于凭空造一个句末。
 */
export function normalizePunctuatedText(raw: string): string {
  // 有围栏就只取围栏里的内容，围栏外的客套话整段丢掉
  const fenced = /```[a-zA-Z]*\n([\s\S]*?)```/.exec(raw)
  const body = fenced ? fenced[1] : raw

  const lines = body
    .split('\n')
    .map((l) => l.replace(LIST_PREFIX, '').trim())
    .filter((l) => l !== '')

  return lines
    .map((l, i) => (i < lines.length - 1 && needsPeriod(l) ? `${l}.` : l))
    .join('\n')
}

/**
 * 这一行该不该补一个句号。
 *
 * 换行是模型给的边界信号，但它比标点弱得多——补出来的句号是**凭空造的**强信号，
 * 造错了会把一句话拦腰截断。所以太短的行不补：
 * 实测续问的接缝处出现过 "It. Started before I was born."，
 * 那个句号就是给一个只有 "It" 的残行补上去的。
 */
const MIN_WORDS_FOR_PERIOD = 3

function needsPeriod(line: string): boolean {
  if (endsSentence(line)) return false
  return line.split(/\s+/).filter(Boolean).length >= MIN_WORDS_FOR_PERIOD
}

// ---------------------------------------------------------------------------
// 对齐
// ---------------------------------------------------------------------------

/**
 * 每个原词发生了什么。
 *
 * 光有一个 coverage 百分比是没法排查的——"62% 对得上"既可能是模型在改词，
 * 也可能是对齐算法自己失步了，两者的修法完全相反。所以每一步都留痕。
 */
export type AlignKind =
  /** 逐词对上（含只差标点/大小写） */
  | 'match'
  /** 模型在这之前插了词，跳过那些插入后对上 */
  | 'skipped-insert'
  /** 模型删掉了这个词（非语音标记 / ASR 噪声）——这是想要的去噪 */
  | 'dropped'
  /** 两边都对不上：模型把这个词改写了。保留原词 */
  | 'kept-original'
  /** 模型提前收尾，后面的原词没被覆盖到。保留原词 */
  | 'tail-unmatched'

export interface AlignStep {
  index: number
  original: string
  /** 采纳的写法；dropped 时为 null */
  result: string | null
  kind: AlignKind
}

export interface Alignment {
  /** 与原词等长。新写法；null 表示这个词被模型删掉了（非语音标记 / ASR 噪声） */
  texts: (string | null)[]
  /** 真正对上的原词数。上层用 matched / 原词数 判断这次输出可不可信 */
  matched: number
  /** 逐词的判定过程。排查"到底是谁的锅"时看它 */
  trace: AlignStep[]
}

/** 往后找一个归一化后相等的下标；找不到返回 -1 */
function findAhead(list: string[], from: number, limit: number, target: string): number {
  if (target === '') return -1
  for (let i = from; i < Math.min(list.length, from + limit); i++) {
    if (normalizeWord(list[i]) === target) return i
  }
  return -1
}

/**
 * 把补好标点的词流对齐回原词流。
 *
 * @param lookahead 允许往前看多少个词去找回同步点。太小了遇到连着几个
 *   被删的词就失步；太大了会把"另一处同名词"误认成同一个词。
 */
export function alignWords(original: string[], punctuated: string[], lookahead = 8): Alignment {
  const texts: (string | null)[] = new Array(original.length).fill(null)
  const trace: AlignStep[] = []
  let matched = 0
  let i = 0
  let j = 0

  const note = (index: number, result: string | null, kind: AlignKind) => {
    texts[index] = result
    trace.push({ index, original: original[index], result, kind })
  }

  while (i < original.length && j < punctuated.length) {
    const a = normalizeWord(original[i])
    const b = normalizeWord(punctuated[j])

    if (a !== '' && a === b) {
      note(i, punctuated[j], 'match')
      matched++
      i++
      j++
      continue
    }

    // 模型多加了词：跳过它。多出来的词没有时间戳，插进去会让后面整体错位。
    const k = findAhead(punctuated, j + 1, lookahead, a)
    if (k >= 0) {
      note(i, punctuated[k], 'skipped-insert')
      matched++
      i++
      j = k + 1
      continue
    }

    // 模型删掉了词：中间这几个原词丢掉（正是我们想要的去噪）
    const m = findAhead(original, i + 1, lookahead, b)
    if (m >= 0) {
      for (let t = i; t < m; t++) note(t, null, 'dropped')
      note(m, punctuated[j], 'match')
      matched++
      i = m + 1
      j++
      continue
    }

    // 两边都对不上（模型把这个词改写了）：保留原词，不给它改写原文的机会
    note(i, original[i], 'kept-original')
    i++
    j++
  }

  // 模型提前收尾了，剩下的原词原样留着——宁可没标点，也不能凭空少词
  for (; i < original.length; i++) note(i, original[i], 'tail-unmatched')

  return { texts, matched, trace }
}

// ---------------------------------------------------------------------------
// 贴回 cues
// ---------------------------------------------------------------------------

interface Slot {
  cueIndex: number
  /** 在 cue.words 里的下标；这条 cue 没有词级时间时为 null */
  wordIndex: number | null
  text: string
  /** 这个词之前有换讲话人标记（R0）。`>>` 已从 text 里剥掉 */
  speakerChange?: boolean
}

/**
 * 换讲话人标记（和 segmenter 的 `SPEAKER_CHANGE` 是同一条规则）。
 *
 * 实测形态：`>>` 和后面那个词挤在同一个 word token 里、中间一个空格——`">> you"`。
 */
const SPEAKER_CHANGE = /^>>\s*/

/**
 * 把 cues 摊平成"一个词一个槽"，非语音标记不进来。
 *
 * ⚠️ **`>>` 在这里就剥掉，并把"换人"单独记在槽上**（v2-M1 §3.4）。
 *
 * 为什么不能原样送给模型：模型会把 `>>` 当噪声删掉，回一个干净的 `"you"`；
 * 而 `normalizeWord(">> you")` 和 `normalizeWord("you")` **都是 `you`**，
 * 于是对齐**成功**、模型版本覆盖原文，`>>` 就此消失。
 * 注意这不是"对不上被丢弃"——调对齐阈值救不了，必须我们自己把它保管起来。
 * （2026-10-06 真机上实地发生过一次，见 v2 TDD §11b。）
 *
 * 剥完之后 `">> [laughter]"` 正好变成 `"[laughter]"`，被下面的非语音判断认出来、
 * 不再当成一个词送给模型——顺带修掉了"把 `>> [laughter]` 当实词喂给模型"这件事。
 * 但换人是真的，所以标记要**往后传**给下一个进得了槽的词。
 */
function slotsOf(cues: Cue[]): Slot[] {
  const slots: Slot[] = []
  /** 被剥成空壳或被判为非语音的词留下的换人标记，等着交给下一个进槽的词 */
  let pending = false

  const push = (cueIndex: number, wordIndex: number | null, raw: string) => {
    const marked = SPEAKER_CHANGE.test(raw.trim())
    const text = raw.trim().replace(SPEAKER_CHANGE, '')
    pending ||= marked

    // 剥完变成非语音（">> [laughter]"）或空壳（单独的 ">>"）→ 不进槽，
    // 但 pending 留着，下一个词接手
    if (!text || isNonSpeech(text)) return

    slots.push({ cueIndex, wordIndex, text, ...(pending ? { speakerChange: true } : {}) })
    pending = false
  }

  cues.forEach((cue, cueIndex) => {
    if (cue.words && cue.words.length > 0) {
      cue.words.forEach((w, wordIndex) => push(cueIndex, wordIndex, w.text))
      return
    }
    for (const text of cue.text.split(/\s+/).filter(Boolean)) push(cueIndex, null, text)
  })

  return slots
}

export interface ApplyResult {
  /** 贴上标点后的 cues；时间戳与原来完全一致，只有文本变了、噪声词少了 */
  cues: Cue[]
  /** 对上的原词比例 0~1。低于阈值说明模型跑飞了，调用方应整段回退 */
  coverage: number
  /** 逐词判定过程，排查用（见 AlignStep） */
  trace: AlignStep[]
}

/**
 * 把补好标点的文本贴回 cues。
 *
 * 只动文本：每个词的 startMs、每条 cue 的 startMs/endMs 全部保留。
 * 被模型判定为噪声的词会消失；一条 cue 的词被删光时这条 cue 整个丢掉。
 */
export function applyPunctuation(cues: Cue[], punctuated: string): ApplyResult {
  const slots = slotsOf(cues)
  if (slots.length === 0) return { cues, coverage: 0, trace: [] }

  const words = punctuated.split(/\s+/).filter(Boolean)
  const { texts, matched, trace } = alignWords(
    slots.map((s) => s.text),
    words,
  )

  // 每条 cue 留下来的词，按原顺序
  const kept = new Map<number, Array<{ text: string; wordIndex: number | null }>>()
  /**
   * 换人标记要还原到**存活下来**的那个词上（v2-M1 §3.4）。
   *
   * 带标记的那个词自己可能没活下来——模型会删噪声词，`">> uh"` 里的 `uh`
   * 正是它最爱删的那种。标记跟着它一起丢的话，补过标点的视频 R0 就静默失效了。
   * 所以和 segmenter 里 `stripNonSpeech` 同一条原则：
   * **换人这件事比承载它的那个词更重要**，词没了就往后传。
   */
  let pendingMark = false
  slots.forEach((slot, i) => {
    const text = texts[i]
    if (text === null) {
      pendingMark ||= slot.speakerChange === true
      return
    }
    const mark = pendingMark || slot.speakerChange === true
    pendingMark = false

    const list = kept.get(slot.cueIndex) ?? []
    // 还原成**和原始 ASR 一字不差**的形态（`">> "` + 词），
    // 这样 segmenter 的 R0 才认得出来——两边用的是同一条正则
    list.push({ text: mark ? `>> ${text}` : text, wordIndex: slot.wordIndex })
    kept.set(slot.cueIndex, list)
  })

  const out: Cue[] = []
  cues.forEach((cue, cueIndex) => {
    const list = kept.get(cueIndex)
    if (!list || list.length === 0) return // 整条都是噪声，丢掉

    const text = list.map((w) => w.text).join(' ')

    if (cue.words && cue.words.length > 0) {
      const timed: WordTiming[] = list.map((w) => ({
        text: w.text,
        // wordIndex 一定有值：有词级时间的 cue，槽位就是按 words 建的
        startMs: cue.words![w.wordIndex as number].startMs,
      }))
      out.push({ ...cue, text, words: timed })
      return
    }

    out.push({ ...cue, text })
  })

  return { cues: out, coverage: matched / slots.length, trace }
}
