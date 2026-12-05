import { describe, expect, it } from 'vitest'
import { cleanSelection, inferLookupKind, lookupKey } from '@shared/lookup'

/**
 * 划词的两个纯函数。放在 shared 是为了渲染进程和主进程用同一套判断——
 * 各写一套就会出现"界面标词组、prompt 按句子解释"。
 */

describe('inferLookupKind', () => {
  it('单个词 → word', () => {
    expect(inferLookupKind('serendipity')).toBe('word')
    expect(inferLookupKind('  well-known  ')).toBe('word')
  })

  it('两三个词的搭配 → phrase', () => {
    expect(inferLookupKind('bank on')).toBe('phrase')
    expect(inferLookupKind('take it for granted')).toBe('phrase')
  })

  it('有句末标点 → sentence，哪怕很短', () => {
    expect(inferLookupKind('Stay hungry.')).toBe('sentence')
    expect(inferLookupKind('Really?')).toBe('word') // 单个词就是单个词，标点不改变这点
    expect(inferLookupKind('You know?')).toBe('sentence')
  })

  it('没标点但很长 → sentence', () => {
    expect(inferLookupKind('one two three four five six seven')).toBe('sentence')
  })
})

describe('cleanSelection', () => {
  it('压缩空白', () => {
    expect(cleanSelection('  bank   on  ')).toBe('bank on')
    expect(cleanSelection('line one\n  line two')).toBe('line one line two')
  })

  it('剥掉两端的标点——双击选词常把逗号引号带进来', () => {
    expect(cleanSelection('"serendipity,"')).toBe('serendipity')
    expect(cleanSelection('(bank)')).toBe('bank')
    expect(cleanSelection('“你好”')).toBe('你好')
  })

  it('词中间的标点必须留着', () => {
    expect(cleanSelection("don't")).toBe("don't")
    expect(cleanSelection('well-known')).toBe('well-known')
  })

  it('句末的问号感叹号留着——它们是判断 sentence 的依据', () => {
    expect(cleanSelection('Stay hungry.')).toBe('Stay hungry.')
    expect(cleanSelection('Really?')).toBe('Really?')
  })

  it('全是标点或空白时返回空串，上层据此不弹查词气泡', () => {
    expect(cleanSelection('   ')).toBe('')
    expect(cleanSelection('...')).toBe('')
  })
})

/**
 * 查重键。这一组全是实测漏掉的情况——
 * 之前查重直接拿清理后的文本比，句末标点参与了比较，于是
 * 双击选中的 "graduated" 和拖选到的 "graduated." 变成两个词条，
 * 收藏过的卡片再查就找不到了。
 */
describe('lookupKey', () => {
  it('句末标点不参与比较（这条就是"读自生词本"漏掉的原因）', () => {
    expect(lookupKey('graduated.')).toBe(lookupKey('graduated'))
    expect(lookupKey('graduated!')).toBe(lookupKey('graduated'))
    expect(lookupKey('Really?')).toBe(lookupKey('really'))
    expect(lookupKey('I never graduated from college.')).toBe(
      lookupKey('I never graduated from college'),
    )
  })

  it('大小写、首尾空白、中间多余空白都不算数', () => {
    expect(lookupKey('  Bank   On ')).toBe(lookupKey('bank on'))
    expect(lookupKey('Stay Hungry')).toBe(lookupKey('stay hungry'))
  })

  it('两端的引号括号省略号也不算数', () => {
    expect(lookupKey('"serendipity,"')).toBe(lookupKey('serendipity'))
    expect(lookupKey('(bank)')).toBe(lookupKey('bank'))
    expect(lookupKey('well…')).toBe(lookupKey('well'))
  })

  it('词中间的标点必须留着——两个不同的词不能撞成一个', () => {
    expect(lookupKey("don't")).toBe("don't")
    expect(lookupKey('well-known')).toBe('well-known')
    expect(lookupKey('dont')).not.toBe(lookupKey("don't"))
  })

  it('不同的词条仍然是不同的键', () => {
    expect(lookupKey('bank')).not.toBe(lookupKey('banks'))
    expect(lookupKey('stay hungry')).not.toBe(lookupKey('stay foolish'))
  })
})
