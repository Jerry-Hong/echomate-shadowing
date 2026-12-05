import { describe, expect, it } from 'vitest'
import {
  cellAriaLabel,
  cellDateLabel,
  formatCellDuration,
  formatStudyDuration,
  studyTier,
  weekdayMon0,
} from '@shared/study-history'

/**
 * 打卡面板的分档与时长写法（v2.1-M6，TDD §9.0 决定 A / C / 8）。
 *
 * 档位一律**卡在边界上**测（K6 那一刀：`<` 改成 `<=` 要在这里红）：
 * 左闭右开，15:00 整是 2 档、30:00 整是 3 档、60:00 整是最深一档。
 */

const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN

describe('studyTier（决定 A：固定五档、左闭右开）', () => {
  it.each([
    [0, 0],
    [1, 1],
    [15 * MIN - 1, 1],
    [15 * MIN, 2],
    [30 * MIN - 1, 2],
    [30 * MIN, 3],
    [60 * MIN - 1, 3],
    [60 * MIN, 4],
    [10 * HOUR, 4],
  ])('%d ms → %d 档', (ms, tier) => {
    expect(studyTier(ms)).toBe(tier)
  })

  it('0 档只表示 ms = 0：哪怕 1ms 也是 1 档', () => {
    expect(studyTier(1)).toBe(1)
  })

  it('负数 / NaN / Infinity 按 0 算', () => {
    for (const bad of [-1, -HOUR, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(studyTier(bad)).toBe(0)
    }
  })
})

describe('formatStudyDuration（决定 C：分钟一律向下取整）', () => {
  it.each([
    [0, '0 分钟'],
    [1, '不到 1 分钟'],
    [59_999, '不到 1 分钟'],
    [MIN, '1 分钟'],
    [MIN + 59_999, '1 分钟'],
    [25 * MIN, '25 分钟'],
    [59 * MIN, '59 分钟'],
    [HOUR - 1, '59 分钟'],
    [HOUR, '1 小时'],
    [HOUR + 5 * MIN, '1 小时 5 分钟'],
    [4 * HOUR, '4 小时'],
    [4 * HOUR + 10 * MIN, '4 小时 10 分钟'],
    [4 * HOUR + 10 * MIN + 59_999, '4 小时 10 分钟'],
    [4 * HOUR + 59 * MIN + 59_999, '4 小时 59 分钟'],
    [30 * HOUR, '30 小时'],
  ])('%d ms →「%s」', (ms, text) => {
    expect(formatStudyDuration(ms)).toBe(text)
  })

  it('宁可少说不说多：差 1ms 到整点仍写成上一个分钟数', () => {
    expect(formatStudyDuration(2 * HOUR - 1)).toBe('1 小时 59 分钟')
  })

  it('负数 / NaN / Infinity 按 0 算', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatStudyDuration(bad)).toBe('0 分钟')
    }
  })
})

describe('formatCellDuration（决定 8：格子里的短写法）', () => {
  it.each([
    [0, ''],
    [1, '<1分'],
    [59_999, '<1分'],
    [MIN, '1分'],
    [25 * MIN, '25分'],
    [41 * MIN + 30 * SEC, '41分'],
    [59 * MIN, '59分'],
    [HOUR - 1, '59分'],
    [HOUR, '1时'],
    [HOUR + 5 * MIN, '1时5分'],
    [2 * HOUR, '2时'],
    [4 * HOUR + 10 * MIN, '4时10分'],
  ])('%d ms →「%s」', (ms, text) => {
    expect(formatCellDuration(ms)).toBe(text)
  })

  it('负数 / NaN / Infinity 按 0 算（空串：格子不写时长）', () => {
    for (const bad of [-1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(formatCellDuration(bad)).toBe('')
    }
  })

  /**
   * 两种写法的分钟数必须同一个口径：格子写「41分」时总累计不能写「42 分钟」。
   * 逐秒扫一遍 0~2 小时，从两种写法里各抠出分钟数对一下。
   */
  it('和 formatStudyDuration 的分钟数同一个口径', () => {
    const minutesOf = (text: string): number => {
      const h = Number(text.match(/(\d+)\s*(小时|时)/)?.[1] ?? 0)
      const m = Number(text.match(/(\d+)\s*(分钟|分)/)?.[1] ?? 0)
      return h * 60 + m
    }
    for (let ms = MIN; ms <= 2 * HOUR; ms += SEC) {
      expect(minutesOf(formatCellDuration(ms)), String(ms)).toBe(
        minutesOf(formatStudyDuration(ms)),
      )
    }
  })
})

/* ───────── 日历格子用的日期（v2.1-M6-2）───────── */

describe('weekdayMon0（周一 = 0 … 周日 = 6）', () => {
  it.each([
    ['2026-11-30', 0], // 周一
    ['2026-12-02', 2], // 周三
    ['2026-12-06', 6], // 周日
    ['2028-02-29', 1], // 闰日，周二
    ['2027-01-01', 4], // 跨年，周五
  ])('%s → %d', (day, w) => {
    expect(weekdayMon0(day)).toBe(w)
  })

  /**
   * 期望值用 UTC 的年月日**独立算**（`Date.UTC` + `getUTCDay`），不经过本地时区——
   * 被测函数走本地日期，两种算法在任何机器时区下都该一致。连扫 800 天，跨两次年、一个闰年、各地夏令时切换日。
   */
  it('连续 800 天和 UTC 独立算法一致', () => {
    const start = Date.UTC(2026, 0, 1)
    for (let i = 0; i < 800; i++) {
      const d = new Date(start + i * 86_400_000)
      const key = d.toISOString().slice(0, 10)
      expect(weekdayMon0(key), key).toBe((d.getUTCDay() + 6) % 7)
    }
  })

  it('格式不对返回 0，不抛', () => {
    for (const bad of ['', '2026-1-2', 'abc', '2026/12/02']) expect(weekdayMon0(bad)).toBe(0)
  })
})

describe('cellDateLabel（决定 8：1 号写「月/1」，其余只写日）', () => {
  it.each([
    ['2026-12-01', '12/1'],
    ['2026-01-01', '1/1'],
    ['2026-11-28', '28'],
    ['2026-12-09', '9'],
    ['坏的', ''],
  ])('%s → %s', (day, label) => {
    expect(cellDateLabel(day)).toBe(label)
  })
})

describe('cellAriaLabel（§9.2）', () => {
  it.each([
    ['2026-11-28', 41 * MIN, '11月28日 学习 41 分钟'],
    ['2026-11-30', 0, '11月30日 没有学习记录'],
    ['2026-12-01', 30 * SEC, '12月1日 学习 不到 1 分钟'],
    ['2026-12-02', HOUR + 4 * MIN, '12月2日 学习 1 小时 4 分钟'],
    ['2026-12-03', Number.NaN, '12月3日 没有学习记录'],
  ])('%s / %d ms → %s', (day, ms, label) => {
    expect(cellAriaLabel(day, ms)).toBe(label)
  })
})
