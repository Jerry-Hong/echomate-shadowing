import { describe, expect, it } from 'vitest'
import { countWords, maskedWordIndices, splitWords } from '@shared/mask'
import { DEFAULT_MASK_CONFIG, MASK_RATIOS, sanitizeMaskConfig } from '@shared/mask-config'
import type { ShadowUnit } from '@shared/types'

/** 这一句被遮住的那几个词的原文 */
function maskedWords(text: string, seed: number, ratio: number, sentenceIndex = 0): string[] {
  const segs = splitWords(text)
  const picked = maskedWordIndices(seed, sentenceIndex, countWords(text), ratio)
  return segs.filter((s) => s.wordIndex >= 0 && picked.has(s.wordIndex)).map((s) => s.text)
}

describe('splitWords 分词', () => {
  /** 最要紧的一条：铺出去的片段拼回来必须和原文逐字相同，不丢不多 */
  it('片段拼起来等于原文', () => {
    for (const text of [
      "Truth be told, I never graduated.",
      '  leading and trailing  ',
      '>> not here anyway',
      '',
      '…',
      "Don't — well-known, isn't it? (Yes.)",
    ]) {
      expect(splitWords(text).map((s) => s.text).join('')).toBe(text)
    }
  })

  it("标点不算进词里：don't, 只有 don't 是词，逗号单独一段", () => {
    const segs = splitWords("don't,")
    expect(segs.filter((s) => s.wordIndex >= 0).map((s) => s.text)).toEqual(["don't"])
    expect(segs.filter((s) => s.wordIndex < 0).map((s) => s.text)).toEqual([','])
  })

  it('撇号和连字符在词中间时不切开', () => {
    expect(splitWords("well-known rock'n'roll").filter((s) => s.wordIndex >= 0).map((s) => s.text))
      .toEqual(['well-known', "rock'n'roll"])
  })

  it('两端的引号括号破折号都不算词的一部分', () => {
    const words = splitWords('“(hello)” — world!').filter((s) => s.wordIndex >= 0)
    expect(words.map((s) => s.text)).toEqual(['hello', 'world'])
  })

  it('词序号从 0 连续编号', () => {
    const words = splitWords('one, two. three').filter((s) => s.wordIndex >= 0)
    expect(words.map((s) => s.wordIndex)).toEqual([0, 1, 2])
  })

  it('空句和纯标点句不崩，词数为 0', () => {
    expect(countWords('')).toBe(0)
    expect(countWords('  ')).toBe(0)
    expect(countWords('… — ,')).toBe(0)
    expect(splitWords('')).toEqual([])
  })

  /** 带 /g 的正则 lastIndex 是有状态的，连着调两次必须给一样的结果 */
  it('连续调用不受上一次匹配位置影响', () => {
    const a = splitWords('one two three')
    const b = splitWords('one two three')
    expect(b).toEqual(a)
    expect(countWords('one two three')).toBe(3)
    expect(countWords('one two three')).toBe(3)
  })

  /** 已知边界，写下来免得以后当成 bug 查半天 */
  it('3.14 会被切成两个词（句点不是连接符，否则 "end. Next" 会连起来）', () => {
    expect(splitWords('3.14').filter((s) => s.wordIndex >= 0).map((s) => s.text)).toEqual([
      '3',
      '14',
    ])
  })
})

describe('maskedWordIndices 遮哪几个', () => {
  const TEXT = 'one two three four five six seven eight'

  it('同一个种子结果完全稳定', () => {
    const a = maskedWords(TEXT, 12345, 50)
    for (let i = 0; i < 20; i++) expect(maskedWords(TEXT, 12345, 50)).toEqual(a)
  })

  it('换个种子结果不一样', () => {
    // 不同种子理论上可能撞出同一组，所以扫一批里**至少有一个**不同即可
    const base = maskedWords(TEXT, 1, 50).join('|')
    const differs = Array.from({ length: 20 }, (_, i) => maskedWords(TEXT, i + 2, 50).join('|'))
    expect(differs.some((d) => d !== base)).toBe(true)
  })

  it('句号不同，遮的位置也不同（整篇不会每句都挖同样的位置）', () => {
    const patterns = Array.from({ length: 10 }, (_, s) => maskedWords(TEXT, 777, 50, s).join('|'))
    expect(new Set(patterns).size).toBeGreaterThan(1)
  })

  it('100% 时每个词都遮', () => {
    expect(maskedWords(TEXT, 42, 100)).toEqual(TEXT.split(' '))
  })

  it('50% 时每句恰好 round(词数 / 2) 个', () => {
    for (let n = 1; n <= 12; n++) {
      const text = Array.from({ length: n }, (_, i) => `w${i}`).join(' ')
      expect(maskedWords(text, 99, 50), `${n} 个词`).toHaveLength(Math.round(n / 2))
    }
  })

  /**
   * 2026-10-10 定：只有一个词的句子在 50% 时**也遮**。
   * 这类句子多半是附和（`Yeah.` `Wow.`）；不遮的话满屏色块里会规律地
   * 露出一串单词短句，读起来像提示而不像练习。
   */
  it('只有一个词的句子，50% 时也遮', () => {
    expect(maskedWords('Yeah.', 7, 50)).toEqual(['Yeah'])
  })

  it('每一句至少有一个洞（k >= 1）', () => {
    for (let n = 1; n <= 12; n++) {
      const text = Array.from({ length: n }, (_, i) => `w${i}`).join(' ')
      expect(maskedWords(text, 5, 50).length).toBeGreaterThanOrEqual(1)
    }
  })

  it('没有词的句子一个都不遮，也不崩', () => {
    expect(maskedWordIndices(1, 0, 0, 100).size).toBe(0)
    expect(maskedWords('… —', 1, 100)).toEqual([])
  })

  /** §4B.2：按单词遮，标点保留 */
  it('遮的永远是词核，标点一个都不在里面', () => {
    const text = "Truth be told, I never graduated. (Really!)"
    for (const ratio of MASK_RATIOS) {
      for (const w of maskedWords(text, 31337, ratio)) {
        expect(w, `"${w}" 里混进了标点`).toMatch(/^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*$/u)
      }
    }
  })

  it('比例越界时按 0~100 钳住，不抛', () => {
    expect(maskedWordIndices(1, 0, 4, -50).size).toBe(0)
    expect(maskedWordIndices(1, 0, 4, 500).size).toBe(4)
  })
})

/**
 * §4B.6：**遮盖不能改 `unit.text`**。
 *
 * 那段文本同时是断句词数、查词上下文和生词本 context 的来源，
 * 掺进去三处都会错、而且都不报错（M1 的 `>>` 已经踩过一次）。
 */
describe('遮盖不改 unit.text', () => {
  it('跑完整篇遮盖之后，units 逐字不变', () => {
    const units: ShadowUnit[] = [
      { index: 0, text: "Truth be told, I never graduated.", startMs: 0, endMs: 1000 },
      { index: 1, text: 'Wow.', startMs: 1000, endMs: 1500, speakerChange: true },
    ]
    const before = JSON.parse(JSON.stringify(units))

    for (const [i, u] of units.entries()) {
      maskedWordIndices(123, i, countWords(u.text), 50)
      splitWords(u.text)
    }

    expect(units).toEqual(before)
  })
})

describe('sanitizeMaskConfig', () => {
  it('什么都没存过时回默认：不遮盖 / 100%', () => {
    expect(sanitizeMaskConfig({})).toEqual({ mode: 'none', ratio: 100 })
    expect(DEFAULT_MASK_CONFIG).toEqual({ mode: 'none', ratio: 100 })
  })

  it('三种模式都认', () => {
    for (const mode of ['none', 'all', 'reveal'] as const) {
      expect(sanitizeMaskConfig({ mode }).mode).toBe(mode)
    }
  })

  it('认识的两档比例原样留下，数字字符串也认（库里存的是文本）', () => {
    expect(sanitizeMaskConfig({ ratio: 50 }).ratio).toBe(50)
    expect(sanitizeMaskConfig({ ratio: '50' }).ratio).toBe(50)
    expect(sanitizeMaskConfig({ ratio: '100' }).ratio).toBe(100)
  })

  /**
   * ⚠️ `Number(null)` 和 `Number('')` 都是 0，而 0 是个有限数。
   * 直接 Number() 的话"这个键从没存过"会被当成"用户选了 0%"。
   */
  it('null / undefined / 空串一律回默认，不会变成 0', () => {
    for (const ratio of [null, undefined, '']) {
      expect(sanitizeMaskConfig({ ratio }).ratio).toBe(100)
    }
  })

  it('脏值和没见过的档位回默认，不吸附到最接近的一档', () => {
    for (const ratio of ['abc', Number.NaN, -1, 0, 37, 75, 1e9]) {
      expect(sanitizeMaskConfig({ ratio }).ratio).toBe(100)
    }
    for (const mode of ['', 'hidden', 42, null, undefined]) {
      expect(sanitizeMaskConfig({ mode }).mode).toBe('none')
    }
  })

  it('模式脏了也不影响比例，反过来也一样', () => {
    expect(sanitizeMaskConfig({ mode: 'nope', ratio: 50 })).toEqual({ mode: 'none', ratio: 50 })
    expect(sanitizeMaskConfig({ mode: 'all', ratio: 'nope' })).toEqual({ mode: 'all', ratio: 100 })
  })
})
