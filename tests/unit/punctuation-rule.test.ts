import { describe, expect, it } from 'vitest'
import {
  endsSentence,
  hasOwnPunctuation,
  OWN_PUNCTUATION_PER_100_WORDS,
} from '@shared/punctuation-rule'
import type { Cue } from '@shared/types'

/**
 * 「要不要补标点」这条规则（v2-M0 §2.2，BACKLOG #5）。
 *
 * 它决定的是**要不要花钱调模型**，所以边界要钉死：
 * 判错一边是白花钱 + 模型改词把对齐率拉垮（实测掉到 33% 整段弃用），
 * 判错另一边是该补的没补、断句只能靠停顿。
 */

const cue = (text: string): Cue => ({ text, startMs: 0, endMs: 1 })
const cues = (...texts: string[]): Cue[] => texts.map(cue)

/** 句末词密度（个/100 词）——和 `hasOwnPunctuation` 同一个算法，用来把实测值写进断言 */
function density(texts: string[]): number {
  const words = texts.join(' ').split(/\s+/).filter(Boolean)
  return words.length === 0 ? 0 : (words.filter(endsSentence).length / words.length) * 100
}

/** 旧判据：以句末标点收尾的 **cue** 占比。只用来演示它为什么不够用 */
function oldCueRatio(texts: string[]): number {
  return texts.filter(endsSentence).length / texts.length
}

describe('endsSentence', () => {
  it.each(['.', '!', '?', '…'])('以 %s 收尾算句末', (mark) => {
    expect(endsSentence(`So that was it${mark}`)).toBe(true)
  })

  /** 字幕里引号和括号收尾很常见，不认的话整份人工字幕都会被判成没标点 */
  it.each([
    ['双引号', 'He said "that is it."'],
    ['单引号', "She called it 'done.'"],
    ['右括号', '(see the note below.)'],
    ['右方括号', 'the result [ok.]'],
  ])('句末标点后跟一个%s仍算句末', (_label, text) => {
    expect(endsSentence(text)).toBe(true)
  })

  it('首尾空白不影响判断——字幕文本里空格到处都是', () => {
    expect(endsSentence('  done.  ')).toBe(true)
    expect(endsSentence('  done  ')).toBe(false)
  })

  it.each([
    ['逗号', 'and then,'],
    ['什么都没有', 'and then'],
    ['空字符串', ''],
  ])('%s不算句末', (_label, text) => {
    expect(endsSentence(text)).toBe(false)
  })

  /**
   * **词内点号不算**。这一条是新判据能把两类分开的关键：
   * 老式 ASR 里唯一的点号就来自这类词，算进去的话读数不是 0 而是 0.2~0.4。
   */
  it.each(['stanford.edu', '24/7', '3.14', 'example.com/path'])('词内点号（%s）不算句末', (w) => {
    expect(endsSentence(w)).toBe(false)
  })
})

/**
 * **真实形状样本**：Nectar House（`nZZ4s9iJKAs`）缓存里的前 20 条 cue，
 * 2026-10-05 从本机 shadow.db 原样截出（整份 1669 条，这里只取开头）。
 *
 * 它就是 2026-10-02 那次问题的主角：**标点、大小写俱全的新式 ASR，
 * 而 cue 在句子中间按时间切开**——
 * "Have I ever cheated on a partner? Yes, I" / "cheated on my ex-girlfriend. I don't"。
 *
 * 留着它不是为了多一条用例，是为了让这个形状**在仓库里有据可查**：
 * 现有三份 fixture 没有一份是这个样子的，所以当初单测全绿也证明不了什么。
 */
const NECTAR_HOUSE_HEAD = [
  'Have I ever cheated on a partner? Yes, I',
  "cheated on my ex-girlfriend. I don't",
  'regret it, I guess, because I feel like',
  'I needed to learn that lesson that of',
  'how important communication and honesty',
  '[music]',
  'is.',
  ">> That's not where you learn the lesson.",
  '[music]',
  'Hey everyone, welcome back to Nectar',
  'House Hangover with Jess and Z.',
  'This episode we are going to be reacting',
  'to episode 6 of Nectar House season 2',
  '[music] with cast member',
  'Xander.',
  '>> Yay. [laughter]',
  ">> So, you might be wondering where's Nut?",
  'Nut overslept and uh we have all been',
  'trying to practice our astral projecting',
  'to yell at him in his dreams.',
]

describe('hasOwnPunctuation · 真实的新式 ASR 形状', () => {
  it('Nectar House 开头 20 条 → 判为自带标点', () => {
    expect(hasOwnPunctuation(cues(...NECTAR_HOUSE_HEAD))).toBe(true)
  })

  /**
   * **这就是 10-02 那次的根因。**
   *
   * 旧判据数的是"有多少 **cue** 以句号收尾"。新式 ASR 的 cue 按时间切，
   * 一句话跨三到五条，只有最后一条才以句号结尾——于是标点明明是完整的，
   * 占比也只有 0.3 左右，低于旧阈值 0.5，整篇照样被送去补标点：
   * 白花钱，模型还在已有标点的文本上改词，对齐率掉下去整段被弃用。
   *
   * 这条用例把那个数字钉在这里，免得将来有人"顺手"把判据改回按 cue 算。
   */
  it('同一段文本，旧判据（按 cue 占比）会算出约 0.3、判成没标点', () => {
    const ratio = oldCueRatio(NECTAR_HOUSE_HEAD)
    expect(ratio).toBeLessThan(0.5) // 旧阈值
    expect(ratio).toBeCloseTo(0.3, 1)
  })

  it('而按词密度算是 8 个/100 词，远在阈值之上', () => {
    expect(density(NECTAR_HOUSE_HEAD)).toBeCloseTo(8.0, 0)
    expect(density(NECTAR_HOUSE_HEAD)).toBeGreaterThan(OWN_PUNCTUATION_PER_100_WORDS)
  })
})

/**
 * 阈值余量。数字全部来自 2026-10-05 的实测（本机 shadow.db + 仓库 fixture），
 * 不是估的。把它们写成用例，是为了让"阈值还有多少余量"这件事**可回归**——
 * 哪天有人把阈值从 2 调到 7，下面这条会立刻红。
 */
describe('hasOwnPunctuation · 阈值 2.0 的实测余量', () => {
  it.each([
    ['老式 ASR stanford-en（真实抓取）', 0.0],
    ['老式 ASR stanford-long-en（真实抓取）', 0.0],
  ])('%s 实测 %s 个/100 词 → 低于阈值，需要补标点', (_label, measured) => {
    expect(measured).toBeLessThan(OWN_PUNCTUATION_PER_100_WORDS)
  })

  it.each([
    ['新式 ASR Paperclip（1269 cues）', 6.14],
    ['新式 ASR Speak American（816 cues）', 10.01],
    ['新式 ASR Nectar House（1669 cues）', 10.21],
    ['人工字幕 punctuated-en', 14.08],
  ])('%s 实测 %s 个/100 词 → 高于阈值，不必补', (_label, measured) => {
    expect(measured).toBeGreaterThan(OWN_PUNCTUATION_PER_100_WORDS)
  })

  /** 最窄的那道余量：对照组恒为 0，而有标点的一侧最低 6.14 —— 3 倍以上 */
  it('有标点那一侧最低的样本仍是阈值的 3 倍以上', () => {
    expect(6.14 / OWN_PUNCTUATION_PER_100_WORDS).toBeGreaterThan(3)
  })
})

describe('hasOwnPunctuation · 基本行为', () => {
  it('通篇带标点 → 自带标点', () => {
    expect(hasOwnPunctuation(cues('First one.', 'Second one.', 'Third one.'))).toBe(true)
  })

  it('老式 ASR 那样一个标点都没有 → 不是自带标点', () => {
    expect(hasOwnPunctuation(cues('first one', 'second one', 'third one'))).toBe(false)
  })

  /**
   * 句子跨多条 cue 也不影响判断——**这正是按词算的意义**。
   * 同一批词，无论切成 1 条还是 10 条 cue，读数必须一样。
   */
  it('同样的文本切成不同数量的 cue，判断结果必须相同', () => {
    const words = 'Have I ever cheated on a partner? Yes, I cheated on my ex-girlfriend. I regret it.'
    const asOneCue = cues(words)
    const asManyCues = cues(...words.split(' ').map((w) => w))

    expect(hasOwnPunctuation(asOneCue)).toBe(true)
    expect(hasOwnPunctuation(asManyCues)).toBe(true)
    expect(density([words])).toBe(density(words.split(' ')))
  })

  /**
   * 阈值边界。正好等于阈值要算"自带"——
   * 这个方向选错只会多跳过一次补标点（代价是断句差一点），
   * 选反了则是多发一次请求（代价是钱 + 模型改词的风险）。
   */
  it('正好达到阈值就算自带标点', () => {
    // 50 个词，其中 1 个以句号收尾 → 正好 2 个/100 词
    const fifty = [...Array.from({ length: 49 }, () => 'word'), 'end.']
    expect(density(fifty)).toBe(OWN_PUNCTUATION_PER_100_WORDS)
    expect(hasOwnPunctuation(cues(fifty.join(' ')))).toBe(true)
  })

  it('差一点点就不算', () => {
    // 51 个词，1 个句末 → 1.96 个/100 词
    const fiftyOne = [...Array.from({ length: 50 }, () => 'word'), 'end.']
    expect(density(fiftyOne)).toBeLessThan(OWN_PUNCTUATION_PER_100_WORDS)
    expect(hasOwnPunctuation(cues(fiftyOne.join(' ')))).toBe(false)
  })

  /**
   * ASR 偶尔会蹦出一两个句号。密度判据对这种情况天然不敏感——
   * 零星几个标点摊到几千个词上，读数接近 0。
   */
  it('长文本里零星几个标点不足以判成自带标点', () => {
    const noisy = Array.from({ length: 300 }, (_, i) => (i % 150 === 0 ? 'word.' : 'word'))
    expect(hasOwnPunctuation(cues(noisy.join(' ')))).toBe(false)
  })

  /**
   * 空字幕走"需要补"那条路是更安全的默认：补一段空文本什么都不会发生，
   * 而判成"自带标点"会让一份真正需要补的空壳字幕永远补不上。
   */
  it.each([
    ['空数组', [] as string[]],
    ['只有空白文本', ['   ', '']],
  ])('%s 不算自带标点，也不崩', (_label, texts) => {
    expect(hasOwnPunctuation(cues(...texts))).toBe(false)
  })
})
