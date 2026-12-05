/**
 * 字幕遮盖的纯函数（v2-M2 §4B.2）。
 *
 * 整个遮盖只作用在**显示层**：这里的输入是一句话的文本，输出是
 * "这一句里哪几个词该盖住"。`unit.text` 一个字节都不改——它同时是
 * 断句词数、查词上下文和生词本 context 的来源，掺进去三处都会错、
 * 而且**都不报错**（和 M1 的 `>>` 是同一条教训，见 TDD §3.8 ③）。
 *
 * 放在 shared/ 里是为了能脱离 React 单测："同一种子结果稳定"
 * 这种性质靠点界面是验不扎实的。
 */

/** 文本切出来的一段：要么是一个词核，要么是词与词之间的东西 */
export interface Segment {
  text: string
  /** 词核在这一句里的序号（从 0 数）；非词（空白、标点）为 -1 */
  wordIndex: number
}

/**
 * **词核**：字母 / 数字，中间可以夹撇号或连字符。
 *
 * 刻意不把两端的标点算进来——§4B.2 要求"按单词遮，标点保留"，
 * 这样 `"don't,"` 只遮 `don't`、逗号露在外面，句子结构还看得出来。
 * 中间的连接符必须认，否则 `don't` 会被切成 `don` + `t` 两个词，
 * 遮一个露一个，看起来像乱码而不是挖空。
 *
 * 已知边界：`3.14` 会被切成 `3` 和 `14`（句点不在连接符里——放进去的话
 * `end. Next` 就连成一个词了）。数字极少是跟读的难点，按这个来。
 */
const WORD = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu

/**
 * 把一句话切成"词核 / 非词"交替的片段，顺序和原文一致。
 *
 * 保证 `segments.map(s => s.text).join('') === text`——渲染层直接按这个
 * 铺出去，不会丢字也不会多字（有单测钉着）。
 */
export function splitWords(text: string): Segment[] {
  const out: Segment[] = []
  let last = 0
  let wordIndex = 0

  // 每次调用都从头匹配：WORD 带 /g，lastIndex 是有状态的
  WORD.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = WORD.exec(text)) !== null) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), wordIndex: -1 })
    out.push({ text: m[0], wordIndex: wordIndex++ })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), wordIndex: -1 })

  return out
}

/** 这一句有几个词核 */
export function countWords(text: string): number {
  WORD.lastIndex = 0
  return text.match(WORD)?.length ?? 0
}

/**
 * 确定性的 32 位哈希。种子 + 句号 + 词序号 → 一个数。
 *
 * 不用 `Math.random()`：遮盖位置必须在"同一次选择"内**完全可复现**，
 * 否则重播、切 tab 回来、往回拖进度条都会重新洗牌，
 * 用户正在看的那句字会在眼前跳（§4B.2 明确不要这个）。
 */
function hash32(seed: number, sentenceIndex: number, wordIndex: number): number {
  let h = (seed ^ Math.imul(sentenceIndex, 0x9e3779b1) ^ Math.imul(wordIndex, 0x85ebca6b)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 13), 0x297a2d39)
  return (h ^ (h >>> 16)) >>> 0
}

const NONE: ReadonlySet<number> = new Set()

/**
 * 这一句里哪几个词该遮（§4B.2）。纯函数：同样的入参永远同样的结果。
 *
 * **按句取整，不是每个词独立掷骰子。** 独立掷骰子写起来更短，但每句遮几个
 * 是浮动的——两个词的句子可能一个不遮、也可能两个全遮，而用户在控件上
 * 选的是"遮一半"。这里先把这一句的词按哈希排个序，取最小的 k 个：
 * `k = round(词数 × 比例)`，于是每句**恰好**是说好的个数。
 *
 * k 的取整到 Math.round：1 词→1、2 词→1、3 词→2、4 词→2、5 词→3。
 * **只有一个词的句子在 50% 时也遮**（2026-10-10 定）：这类句子多半是附和
 * （`Yeah.` `Wow.`，M1 实测 658 个单元里 82 个 ≤2 词），不遮的话满屏色块里
 * 会规律地露出一串单词短句，读起来像提示而不像练习；而 `k ≥ 1` 也保证
 * **每一句都至少有一个洞**，行与行的难度才一致。
 */
export function maskedWordIndices(
  seed: number,
  sentenceIndex: number,
  wordCount: number,
  ratio: number,
): ReadonlySet<number> {
  if (wordCount <= 0) return NONE

  const r = Math.max(0, Math.min(100, ratio)) / 100
  const k = Math.round(wordCount * r)
  if (k <= 0) return NONE
  if (k >= wordCount) return new Set(Array.from({ length: wordCount }, (_, i) => i))

  const ranked = Array.from({ length: wordCount }, (_, i) => i).sort((a, b) => {
    const ha = hash32(seed, sentenceIndex, a)
    const hb = hash32(seed, sentenceIndex, b)
    // 哈希撞了就按词序号定序——留着 a - b 是为了结果**绝对**确定，
    // 不依赖 Array.prototype.sort 在等值时的稳定性细节
    return ha - hb || a - b
  })

  return new Set(ranked.slice(0, k))
}
