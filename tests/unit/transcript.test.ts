import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findActiveUnitIndex, findUnitByText } from '@shared/transcript'
import type { ShadowUnit } from '@shared/types'
import { parseJson3 } from '../../electron/main/services/captions'
import { segment } from '../../electron/main/services/segmenter'

function u(index: number, startMs: number, endMs: number): ShadowUnit {
  return { index, text: `s${index}`, startMs, endMs }
}

// 三句，句间留了空隙（2000-2500、4000-5000 没人说话）
const units = [u(0, 0, 2000), u(1, 2500, 4000), u(2, 5000, 7000)]

describe('findActiveUnitIndex', () => {
  it('落在句子区间内时命中该句', () => {
    expect(findActiveUnitIndex(units, 0)).toBe(0)
    expect(findActiveUnitIndex(units, 1500)).toBe(0)
    expect(findActiveUnitIndex(units, 3000)).toBe(1)
    expect(findActiveUnitIndex(units, 6999)).toBe(2)
  })

  it('句子起点是闭区间，切换发生在起点那一刻', () => {
    expect(findActiveUnitIndex(units, 2499)).toBe(0)
    expect(findActiveUnitIndex(units, 2500)).toBe(1)
    expect(findActiveUnitIndex(units, 4999)).toBe(1)
    expect(findActiveUnitIndex(units, 5000)).toBe(2)
  })

  it('落在句间空隙时保持在上一句，不会闪回无高亮', () => {
    expect(findActiveUnitIndex(units, 2200)).toBe(0)
    expect(findActiveUnitIndex(units, 4500)).toBe(1)
  })

  it('第一句开始之前没有高亮', () => {
    expect(findActiveUnitIndex([u(0, 1000, 2000)], 0)).toBe(-1)
    expect(findActiveUnitIndex([u(0, 1000, 2000)], 999)).toBe(-1)
  })

  it('播完之后停在最后一句', () => {
    expect(findActiveUnitIndex(units, 999_999)).toBe(2)
  })

  it('空文本不崩溃', () => {
    expect(findActiveUnitIndex([], 1000)).toBe(-1)
  })

  it('单句文本', () => {
    const one = [u(0, 0, 1000)]
    expect(findActiveUnitIndex(one, -1)).toBe(-1)
    expect(findActiveUnitIndex(one, 0)).toBe(0)
    expect(findActiveUnitIndex(one, 99_999)).toBe(0)
  })
})

describe('findActiveUnitIndex 在真实字幕上的表现', () => {
  const raw = readFileSync(join(import.meta.dirname, '../fixtures/stanford-en.json3'), 'utf8')
  const real = segment(parseJson3(raw))

  it('逐句扫过去，下标单调不回退', () => {
    let prev = -1
    for (const unit of real) {
      const i = findActiveUnitIndex(real, unit.startMs)
      expect(i).toBeGreaterThanOrEqual(prev)
      prev = i
    }
  })

  it('每一句的起点都命中它自己', () => {
    real.forEach((unit, idx) => {
      expect(findActiveUnitIndex(real, unit.startMs)).toBe(idx)
    })
  })

  it('二分和线性扫描结果一致', () => {
    const linear = (ms: number) => {
      let ans = -1
      real.forEach((unit, i) => {
        if (unit.startMs <= ms) ans = i
      })
      return ans
    }
    const last = real[real.length - 1].endMs
    for (let ms = 0; ms <= last; ms += 137) {
      expect(findActiveUnitIndex(real, ms)).toBe(linear(ms))
    }
  })
})

/**
 * 生词本「跳回原句」用的。
 *
 * 为什么不用保存时的 context 直接比对：那句话是**当时**的断句结果，
 * 而字幕可能已经被重新补过标点、重新断过句了，逐字比对基本必然落空。
 * 所以按词条本身去找，并且忽略大小写和标点。
 */
describe('findUnitByText', () => {
  const units: ShadowUnit[] = [
    { index: 0, text: 'Today I want to tell you three stories.', startMs: 0, endMs: 3000 },
    { index: 1, text: 'It was pure serendipity that we met.', startMs: 3000, endMs: 6000 },
    { index: 2, text: 'I never graduated from college.', startMs: 6000, endMs: 9000 },
  ]

  it('找到包含这个词的那一句', () => {
    expect(findUnitByText(units, 'serendipity')).toBe(1)
  })

  it('大小写和标点都不算数——收藏时框进来的句号不该让它找不到', () => {
    expect(findUnitByText(units, 'College.')).toBe(2)
    expect(findUnitByText(units, 'SERENDIPITY')).toBe(1)
  })

  it('整句也能找，即使断句之后标点变了', () => {
    expect(findUnitByText(units, 'I never graduated from college')).toBe(2)
  })

  it('找不到返回 -1，让调用方决定怎么办（而不是默默跳到第一句）', () => {
    expect(findUnitByText(units, 'nonexistent')).toBe(-1)
    expect(findUnitByText(units, '')).toBe(-1)
    expect(findUnitByText([], 'serendipity')).toBe(-1)
  })

  /** 多句都含这个词时取第一句——用户收藏的多半是第一次遇到它的地方 */
  it('多句命中时取最靠前的一句', () => {
    const many: ShadowUnit[] = [
      { index: 0, text: 'College is expensive.', startMs: 0, endMs: 1000 },
      { index: 1, text: 'I never graduated from college.', startMs: 1000, endMs: 2000 },
    ]
    expect(findUnitByText(many, 'college')).toBe(0)
  })
})
