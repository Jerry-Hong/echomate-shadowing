import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Cue } from '@shared/types'
import { parseJson3 } from '../../electron/main/services/captions'
import {
  segment,
  toTokens,
  DEFAULT_SEGMENT_OPTIONS,
} from '../../electron/main/services/segmenter'

const raw = readFileSync(join(import.meta.dirname, '../fixtures/stanford-en.json3'), 'utf8')
const realCues = parseJson3(raw)

/**
 * 这个文件只剩两块：**分词（toTokens）**和**真实字幕上的不变量**。
 *
 * R1/R2/R3 的行为验收整体搬到了 `segmenter-rules.test.ts`——
 * 原先这里那些用例断言的是 v0 的 maxWords / 气口 / punctuated 分岔，
 * 而那套东西已经整个不存在了（唯一一条路就是 R1/R2/R3）。
 */

describe('toTokens - 词级时间与静音估计', () => {
  it('单个词不会被算成十几秒（滚动窗口的 cue.endMs 不可信）', () => {
    const cues: Cue[] = [
      // "very" 是这条 cue 的最后一个词，cue 却一直延续到 20 秒后
      { text: 'thank you very', startMs: 1000, endMs: 21_000, words: [
        { text: 'thank', startMs: 1000 },
        { text: 'you', startMs: 1200 },
        { text: 'very', startMs: 1400 },
      ] },
      { text: 'much', startMs: 25_000, endMs: 26_000, words: [{ text: 'much', startMs: 25_000 }] },
    ]

    const toks = toTokens(cues)
    const very = toks.find((t) => t.text === 'very')!
    expect(very.endMs - very.startMs).toBeLessThan(1500)
    // 后面那一大段静音要被识别出来，而不是被算进这个词里
    expect(very.silenceAfterMs).toBeGreaterThan(20_000)
  })

  it('cue 内部的词也能算出静音（不是恒为 0）', () => {
    const cues: Cue[] = [
      { text: 'so why I drop', startMs: 0, endMs: 9000, words: [
        { text: 'so', startMs: 0 },
        { text: 'why', startMs: 300 },
        // 这里停了 1 秒
        { text: 'I', startMs: 1600 },
        { text: 'drop', startMs: 1800 },
      ] },
    ]

    const toks = toTokens(cues)
    expect(toks[1].silenceAfterMs).toBeGreaterThan(900)
    expect(toks[0].silenceAfterMs).toBeLessThan(200)
  })

  it('人工字幕整行的结束时间原样保留，不按估算截断', () => {
    const cues: Cue[] = [
      { text: 'That is a complete line of dialogue', startMs: 0, endMs: 4000 },
      { text: 'and here is another one', startMs: 6000, endMs: 9000 },
    ]

    const toks = toTokens(cues)
    // 行尾多留 250ms 尾音，但不会把后面 2 秒静音都吃进来
    expect(toks[0].endMs).toBe(4250)
    expect(toks[0].silenceAfterMs).toBe(2000)
    // 最后一行没有"下一个 token"，原始结束时间原样保留
    expect(toks[1].endMs).toBe(9000)
  })

  it('整行字幕的词数按实际词数算，不是 1', () => {
    const toks = toTokens([{ text: 'one two three four', startMs: 0, endMs: 2000 }])
    expect(toks[0].words).toBe(4)
  })
})

describe('segment - 在真实字幕上的不变量', () => {
  const units = segment(realCues)

  it('产出非空跟读单元', () => {
    expect(units.length).toBeGreaterThan(3)
  })

  it('index 连续、文本非空', () => {
    units.forEach((u, i) => {
      expect(u.index).toBe(i)
      expect(u.text.trim().length).toBeGreaterThan(0)
    })
  })

  it('时间戳单调、不倒挂（回切重播依赖这一点）', () => {
    for (const u of units) {
      expect(u.endMs).toBeGreaterThanOrEqual(u.startMs)
    }
    for (let i = 1; i < units.length; i++) {
      expect(units[i].startMs).toBeGreaterThanOrEqual(units[i - 1].startMs)
    }
  })

  /**
   * ⚠️ 不再有"词数上限"这回事——R1/R2/R3 绝不按词数硬切。
   * 这里守的是**长度不失控**：允许偶尔偏长，但不能出现几十词的巨块，
   * 否则说明 R3 没起作用。longSpanWords 是 30，留一倍余量。
   */
  it('单元长度不失控，没有几十词的巨块', () => {
    const longest = Math.max(...units.map((u) => u.text.split(/\s+/).length))
    expect(longest).toBeLessThan(DEFAULT_SEGMENT_OPTIONS.longSpanWords * 2)
  })

  it('不丢词：所有单元拼起来等于原字幕的词序列（非语音标记除外）', () => {
    const isMarker = (t: string) => /^[[(][^\])]*[\])]$/.test(t.trim())
    const fromUnits = units.flatMap((u) => u.text.split(/\s+/)).join(' ')
    const fromCues = realCues
      .flatMap((c) => (c.words ? c.words.map((w) => w.text) : c.text.split(/\s+/)))
      .filter((w) => !isMarker(w))
      .join(' ')
    expect(fromUnits).toBe(fromCues)
  })

  it('[Music] / [Applause] 这类非语音标记不会进入跟读单元', () => {
    // 让人"跟读掌声"没有意义，而且它们会把单元时长撑得很长
    expect(units.some((u) => /\[(Music|Applause|Laughter)\]/i.test(u.text))).toBe(false)
    // 但原始字幕里确实有，确保这条测试不是因为数据里本来就没有而通过
    expect(realCues.some((c) => /\[Music\]/i.test(c.text))).toBe(true)
  })
})

/**
 * 文本补过标点之后，"停顿"这个信号的地位就变了。
 *
 * 没有标点时停顿是唯一的边界线索，所以只要静音够长、词数够多就切。
 * 有标点之后再这么切，就是拿一个弱信号去打断一个强信号——
 * 真机上补标点明明成功了（99% 对齐），全文看起来还是碎的：
 *   "Thank you. I'm honored to be with you today for your commencement"
 *   "from one of the finest universities in the"
 *   "world. Truth be told, I never graduated from"
 * 句子被拦腰截断，跟读时一口气读不完一句话。
 */