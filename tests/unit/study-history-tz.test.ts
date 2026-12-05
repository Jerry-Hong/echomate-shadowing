import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { recentDayKeys } from '@shared/study-day'

/**
 * 打卡面板的"近 30 天"按**所在时区的本地日期**算，不是 UTC（v2.1-M6 §9.4，K3 那一刀）。
 *
 * **故意**用一个绝对时刻 `Date.UTC(2026, 10, 30, 11, 0)`：
 *   · 在 `Pacific/Kiritimati`（UTC+14）是 12-01 01:00；
 *   · 在 `Pacific/Niue`（UTC−11）是 11-30 00:00。
 * 同一个时刻，两个时区的"今天"差一天，而它的 UTC 日期是 11-30——
 * 拿 `toISOString().slice(0, 10)` 拼日期的话，Kiritimati 那一组当场红。
 *
 * 它和 BACKLOG #37 不矛盾：#37 的坑是"写死 UTC 时刻、却**不固定时区**就期望某个本地结果"；
 * 这里时区固定、期望值用 `Intl` 按那个时区**独立算**，不 import 被测函数。
 *
 * ## 时区怎么切
 *
 * 照 study-day-dst.test.ts：改 `process.env.TZ`（Node 会据此重置缓存的时区），
 * 文件末尾还原。这里一个文件切两次，各在自己那组的 `beforeAll` 里切；
 * 每组第一条是**哨兵**——时区真的切过去了，否则下面几条等于没验。
 * （§9.4：如果同一个文件里切两次不生效，哨兵会红，那就拆成两个文件。）
 */

const ORIGINAL_TZ = process.env.TZ
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

const INSTANT = Date.UTC(2026, 10, 30, 11, 0)

/** 这个时刻在 `timeZone` 里是哪天，`YYYY-MM-DD`（en-CA 的短日期就是这个形状） */
function dayIn(timeZone: string, ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms))
}

/** 从 `last` 往回 n 个日历日，纯日历运算（走 UTC 拼字符串），不经过被测函数 */
function calendarBack(last: string, n: number): string[] {
  const [y, m, d] = last.split('-').map(Number)
  return Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - (n - 1 - i))).toISOString().slice(0, 10),
  )
}

for (const { tz, today } of [
  { tz: 'Pacific/Kiritimati', today: '2026-12-01' },
  { tz: 'Pacific/Niue', today: '2026-11-30' },
]) {
  describe(`recentDayKeys 在 ${tz}`, () => {
    beforeAll(() => {
      process.env.TZ = tz
    })

    it('哨兵：时区真的切过去了，而且这个时刻在这里就是那一天', () => {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(tz)
      expect(dayIn(tz, INSTANT)).toBe(today)
      // 本地年月日也确实是那一天（Date 的本地字段跟着 TZ 走了）
      const local = new Date(INSTANT)
      expect([local.getFullYear(), local.getMonth() + 1, local.getDate()]).toEqual(
        today.split('-').map(Number),
      )
    })

    it('最后一个是当地的今天', () => {
      expect(recentDayKeys(INSTANT, 30).at(-1)).toBe(dayIn(tz, INSTANT))
    })

    it('30 天整段等于按当地日历往回数', () => {
      expect(recentDayKeys(INSTANT, 30)).toEqual(calendarBack(dayIn(tz, INSTANT), 30))
    })
  })
}

describe('两个时区对同一时刻给出不同的"今天"', () => {
  it('Kiritimati 比 Niue 早一天——这正是这个文件挑这两个时区的理由', () => {
    expect(dayIn('Pacific/Kiritimati', INSTANT)).toBe('2026-12-01')
    expect(dayIn('Pacific/Niue', INSTANT)).toBe('2026-11-30')
    // 而 UTC 日期是 11-30：拿 toISOString 拼的话，Kiritimati 那一组会红
    expect(new Date(INSTANT).toISOString().slice(0, 10)).toBe('2026-11-30')
  })
})
