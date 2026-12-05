import { describe, expect, it } from 'vitest'
import { DAY_MS, grade, initialReviewState } from '../../electron/main/services/srs'

const NOW = 1_700_000_000_000

describe('SM-2 排程', () => {
  it('新词条立即到期', () => {
    const s = initialReviewState(NOW)
    expect(s.dueAt).toBe(NOW)
    expect(s.repetitions).toBe(0)
  })

  it('前两次答对的间隔是 1 天和 6 天', () => {
    const s1 = grade(initialReviewState(NOW), 4, NOW)
    expect(s1.intervalDays).toBe(1)
    expect(s1.dueAt).toBe(NOW + DAY_MS)

    const s2 = grade(s1, 4, NOW + DAY_MS)
    expect(s2.intervalDays).toBe(6)
  })

  it('第三次起间隔按 easiness 增长', () => {
    let s = initialReviewState(NOW)
    s = grade(s, 5, NOW)
    s = grade(s, 5, NOW)
    const s3 = grade(s, 5, NOW)
    expect(s3.intervalDays).toBeGreaterThan(6)
    expect(s3.repetitions).toBe(3)
  })

  it('答错重置进度、记一次失误、明天再来', () => {
    let s = initialReviewState(NOW)
    s = grade(s, 5, NOW)
    s = grade(s, 5, NOW)
    const failed = grade(s, 1, NOW)
    expect(failed.repetitions).toBe(0)
    expect(failed.intervalDays).toBe(1)
    expect(failed.lapses).toBe(1)
    expect(failed.dueAt).toBe(NOW + DAY_MS)
  })

  it('easiness 有 1.3 下限', () => {
    let s = initialReviewState(NOW)
    for (let i = 0; i < 10; i++) s = grade(s, 0, NOW)
    expect(s.easiness).toBeGreaterThanOrEqual(1.3)
  })

  it('拒绝非法评分', () => {
    const s = initialReviewState(NOW)
    expect(() => grade(s, 6, NOW)).toThrow(RangeError)
    expect(() => grade(s, -1, NOW)).toThrow(RangeError)
    expect(() => grade(s, 3.5, NOW)).toThrow(RangeError)
  })
})
