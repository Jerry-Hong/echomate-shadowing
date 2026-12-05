import { describe, expect, it } from 'vitest'
import type { Cue } from '@shared/types'
import {
  alignWords,
  applyPunctuation,
  chunkWords,
  cuesToPlainText,
  normalizePunctuatedText,
  normalizeWord,
} from '../../electron/main/services/punctuation'

/** 造一条带词级时间的 cue（自动字幕就长这样：逐词有时间、通篇没标点） */
function cueOf(words: string[], startMs: number, gapMs = 300): Cue {
  return {
    text: words.join(' '),
    startMs,
    endMs: startMs + words.length * gapMs,
    words: words.map((text, i) => ({ text, startMs: startMs + i * gapMs })),
  }
}

describe('normalizeWord', () => {
  it('大小写、标点、撇号都不影响是否算同一个词', () => {
    expect(normalizeWord('College,')).toBe('college')
    expect(normalizeWord("don't")).toBe('dont')
    expect(normalizeWord('dont')).toBe('dont')
    expect(normalizeWord('"Hello!"')).toBe('hello')
  })

  it('纯符号归一化成空串——空串不参与匹配', () => {
    expect(normalizeWord('—')).toBe('')
  })
})

describe('cuesToPlainText', () => {
  it('摊平成一串词，非语音标记先剔掉——那不是话，喂给模型只会添乱', () => {
    const cues = [cueOf(['i', 'never', '[Applause]', 'graduated'], 0), cueOf(['from', 'college'], 2000)]
    expect(cuesToPlainText(cues)).toBe('i never graduated from college')
  })

  it('没有词级时间时退化为整条 cue 的文本', () => {
    const cues: Cue[] = [{ text: 'I never graduated.', startMs: 0, endMs: 1000 }]
    expect(cuesToPlainText(cues)).toBe('I never graduated.')
  })
})

describe('chunkWords', () => {
  it('按词数切块，最后一块允许不满', () => {
    expect(chunkWords(['a', 'b', 'c', 'd', 'e'], 2)).toEqual([['a', 'b'], ['c', 'd'], ['e']])
  })

  it('空输入不产出空块', () => {
    expect(chunkWords([], 10)).toEqual([])
  })
})

describe('normalizePunctuatedText', () => {
  it('剥掉围栏和前后废话，只留正文', () => {
    const raw = ['好的，这是结果：', '```', 'I never graduated.', 'It was fine.', '```'].join('\n')
    expect(normalizePunctuatedText(raw)).toBe('I never graduated.\nIt was fine.')
  })

  it('剥掉编号和列表符号——模型很爱自作主张加这些', () => {
    expect(normalizePunctuatedText('1. First line.\n- Second line.')).toBe(
      'First line.\nSecond line.',
    )
  })

  it('末尾没有句末标点的行补一个句号，换行这个边界信号才不会丢', () => {
    expect(normalizePunctuatedText('I went home\nIt was late.')).toBe('I went home.\nIt was late.')
  })

  it('最后一行不补——它多半是被分块切断的半句，补了等于凭空造一个句末', () => {
    expect(normalizePunctuatedText('I went home.\nand then I')).toBe('I went home.\nand then I')
  })

  /**
   * 回归测试：真机上续问的接缝处出现过 "It. Started before I was born."，
   * 那个句号是给一个只有 "It" 的残行补的，硬生生把句子拦腰截断。
   */
  it('太短的行不补句号——凭空造一个句末比没有句末更糟', () => {
    expect(normalizePunctuatedText('So why did I drop out?\nIt\nstarted before I was born.')).toBe(
      'So why did I drop out?\nIt\nstarted before I was born.',
    )
  })
})

describe('alignWords', () => {
  it('逐词对上时，原词被换成带标点的写法', () => {
    const r = alignWords(['i', 'never', 'graduated'], ['I', 'never', 'graduated.'])
    expect(r.texts).toEqual(['I', 'never', 'graduated.'])
    expect(r.matched).toBe(3)
  })

  it('模型删掉的词（非语音标记、口吃）在结果里为 null，表示这个词要丢掉', () => {
    const r = alignWords(
      ['i', '[Applause]', 'never', 'uh', 'graduated'],
      ['I', 'never', 'graduated.'],
    )
    expect(r.texts).toEqual(['I', null, 'never', null, 'graduated.'])
    expect(r.matched).toBe(3)
  })

  it('模型多加了词时跳过它，绝不把它插进带时间的词流里', () => {
    // 多出来的 "actually" 没有时间戳，插进去会让后面所有词错位
    const r = alignWords(['i', 'never', 'graduated'], ['I', 'actually', 'never', 'graduated.'])
    expect(r.texts).toEqual(['I', 'never', 'graduated.'])
    expect(r.matched).toBe(3)
  })

  it('模型换掉了某个词时保留原词，不让它悄悄改写原文', () => {
    const r = alignWords(['i', 'never', 'graduated'], ['I', 'nether', 'graduated.'])
    expect(r.texts).toEqual(['I', 'never', 'graduated.'])
    expect(r.matched).toBe(2)
  })

  it('模型只补了一半就停了，剩下的原词原样保留', () => {
    const r = alignWords(['i', 'never', 'graduated', 'from', 'college'], ['I', 'never'])
    expect(r.texts).toEqual(['I', 'never', 'graduated', 'from', 'college'])
    expect(r.matched).toBe(2)
  })

  it('整段对不上时 matched 很低——上层靠这个判定"这次不能用"', () => {
    const r = alignWords(['i', 'never', 'graduated'], ['完全', '不相干', '的', '内容'])
    expect(r.matched).toBe(0)
  })
})

describe('applyPunctuation', () => {
  it('把标点贴回去，词级时间一毫秒都不动', () => {
    const cues = [cueOf(['i', 'never', 'graduated', 'from', 'college'], 1000, 200)]
    const out = applyPunctuation(cues, 'I never graduated from college.')

    expect(out.coverage).toBe(1)
    expect(out.cues[0].text).toBe('I never graduated from college.')
    expect(out.cues[0].words).toEqual([
      { text: 'I', startMs: 1000 },
      { text: 'never', startMs: 1200 },
      { text: 'graduated', startMs: 1400 },
      { text: 'from', startMs: 1600 },
      { text: 'college.', startMs: 1800 },
    ])
    // 原 cue 的起止时间不变——播放器和断句都建立在它之上
    expect(out.cues[0].startMs).toBe(1000)
  })

  it('跨 cue 也能对齐：模型看到的是整篇，不知道字幕是怎么分条的', () => {
    const cues = [cueOf(['i', 'never'], 0, 100), cueOf(['graduated', 'from', 'college'], 1000, 100)]
    const out = applyPunctuation(cues, 'I never graduated.\nFrom college.')

    expect(out.cues[0].text).toBe('I never')
    expect(out.cues[1].text).toBe('graduated. From college.')
    expect(out.cues[1].words?.[0]).toEqual({ text: 'graduated.', startMs: 1000 })
  })

  it('非语音标记被丢掉，且不会在文本里留下空洞', () => {
    const cues = [cueOf(['[Music]', 'i', 'never', '[Applause]', 'graduated'], 0, 100)]
    const out = applyPunctuation(cues, 'I never graduated.')

    expect(out.cues[0].text).toBe('I never graduated.')
    expect(out.cues[0].words).toHaveLength(3)
    // 第一个词被丢了，起点跟着挪到真正第一个还在的词上
    expect(out.cues[0].words?.[0]).toEqual({ text: 'I', startMs: 100 })
  })

  it('整条 cue 的词都被丢光时，这条 cue 整个消失', () => {
    const cues = [cueOf(['[Music]'], 0, 100), cueOf(['hello', 'there'], 1000, 100)]
    const out = applyPunctuation(cues, 'Hello there.')

    expect(out.cues).toHaveLength(1)
    expect(out.cues[0].text).toBe('Hello there.')
  })

  it('模型跑飞时 coverage 很低，上层据此整段回退', () => {
    const cues = [cueOf(['i', 'never', 'graduated', 'from', 'college'], 0, 100)]
    const out = applyPunctuation(cues, '这是一段完全不相干的中文回答。')

    expect(out.coverage).toBeLessThan(0.5)
  })

  it('没有词级时间的 cue 也能贴（人工字幕的形状），词数不变', () => {
    const cues: Cue[] = [{ text: 'i never graduated', startMs: 0, endMs: 1000 }]
    const out = applyPunctuation(cues, 'I never graduated.')

    expect(out.cues[0].text).toBe('I never graduated.')
    expect(out.cues[0].words).toBeUndefined()
  })
})
