import { describe, expect, it } from 'vitest'
import {
  isStudyDay,
  localDayKey,
  recentDayKeys,
  splitAcrossLocalDays,
  startOfLocalDay,
} from '@shared/study-day'
import { formatDate } from '@shared/youtube'

/**
 * 学习时长的"哪一天"（v2-M3 §5.2 跨 0 点）。
 *
 * 所有断言都**用本地时间自己构造预期值**，所以在任何时区都成立——
 * 写死 '2026-10-12' 的话，在 UTC 以东的机器上过了午夜就会红，
 * 而那是测试的问题、不是代码的问题（tests/unit/youtube.test.ts 同一条规矩）。
 */

const HOUR = 60 * 60 * 1000

describe('localDayKey', () => {
  /**
   * 库里那一行的 key（localDayKey）和界面上显示的日期（formatDate）
   * 必须是同一天。两套"今天"的定义一旦漂开，表现出来是
   * "今天的时间怎么没了"，而两个函数单独看都没错。
   */
  it('和 formatDate 对同一时刻说的是同一天', () => {
    for (const d of [
      new Date(2026, 9, 12, 0, 0, 0, 0),
      new Date(2026, 9, 12, 7, 0),
      new Date(2026, 9, 12, 23, 30),
      new Date(2026, 0, 5, 12, 0),
      new Date(2026, 11, 31, 23, 59, 59, 999),
    ]) {
      expect(localDayKey(d.getTime())).toBe(formatDate(d.getTime()))
    }
  })

  it('按本地年月日拼，不被时区错一天', () => {
    const d = new Date(2026, 9, 12, 23, 30) // 本地 2026-10-12 23:30
    expect(localDayKey(d.getTime())).toBe('2026-10-12')

    // 同一时刻的 UTC 日期可能已经是 10-13 了。真出现这种情况时，
    // 这条保证我们记的仍然是用户所在时区看到的那一天。
    const utcDay = d.toISOString().slice(0, 10)
    if (utcDay !== '2026-10-12') expect(localDayKey(d.getTime())).not.toBe(utcDay)
  })

  it('月和日补到两位', () => {
    expect(localDayKey(new Date(2026, 0, 5).getTime())).toBe('2026-01-05')
  })

  /**
   * 非有限输入**不许退化成某一天**。编一个 1970-01-01 出来会把脏数据
   * 安静地写进库；给一个 isStudyDay 认不出的形状，坏值会在 IPC 入口被挡掉。
   */
  it('非有限输入产出的不是一个合法日期', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isStudyDay(localDayKey(bad))).toBe(false)
    }
  })
})

describe('startOfLocalDay', () => {
  it('是那一天的本地 00:00:00.000', () => {
    const t = new Date(2026, 9, 12, 15, 42, 7, 123).getTime()
    const start = startOfLocalDay(t)
    const d = new Date(start)
    expect([d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]).toEqual([0, 0, 0, 0])
    expect(localDayKey(start)).toBe(localDayKey(t))
  })

  /** 午夜整点归**新**的一天，它前面那一毫秒归旧的一天 */
  it('午夜那一毫秒的归属：00:00:00.000 是新一天，前 1ms 是旧一天', () => {
    const midnight = startOfLocalDay(new Date(2026, 9, 13, 10, 0).getTime())
    expect(localDayKey(midnight)).toBe('2026-10-13')
    expect(localDayKey(midnight - 1)).toBe('2026-10-12')
  })
})

describe('isStudyDay', () => {
  it('接受 YYYY-MM-DD', () => {
    expect(isStudyDay('2026-10-12')).toBe(true)
    expect(isStudyDay('2026-01-05')).toBe(true)
  })

  /**
   * 连月日范围一起查，不只看形状：'2026-13-45' 符合 \d{4}-\d{2}-\d{2}
   * 但它不是任何一天，进了库就是一行永远读不到的垃圾。
   */
  it('形状对但不是一天的也拒掉', () => {
    expect(isStudyDay('2026-13-01')).toBe(false)
    expect(isStudyDay('2026-00-01')).toBe(false)
    expect(isStudyDay('2026-10-32')).toBe(false)
    expect(isStudyDay('2026-10-00')).toBe(false)
  })

  it('形状不对的、以及不是字符串的，一律拒掉', () => {
    for (const bad of [
      '2026-1-2',
      '26-10-12',
      '2026/10/12',
      '2026-10-12T00:00:00',
      ' 2026-10-12',
      '',
      'NaN-NaN-NaN',
      null,
      undefined,
      20261012,
      { day: '2026-10-12' },
    ]) {
      expect(isStudyDay(bad)).toBe(false)
    }
  })
})

describe('splitAcrossLocalDays', () => {
  const at = (h: number, m = 0, s = 0, ms = 0) =>
    new Date(2026, 9, 12, h, m, s, ms).getTime()

  it('没跨 0 点就是一桶，而且一毫秒不差', () => {
    expect(splitAcrossLocalDays(at(10), at(10, 0, 30), 30_000)).toEqual([
      { day: '2026-10-12', ms: 30_000 },
    ])
  })

  /**
   * §5.2：0 点前的记前一天、0 点后的记新一天。
   * 23:59:58.200 → 00:00:00.200，走过 2000ms，午夜切在 1800/200 处。
   */
  it('跨 0 点按墙钟比例分到两天', () => {
    const from = at(23, 59, 58, 200)
    const to = new Date(2026, 9, 13, 0, 0, 0, 200).getTime()

    expect(splitAcrossLocalDays(from, to, 2000)).toEqual([
      { day: '2026-10-12', ms: 1800 },
      { day: '2026-10-13', ms: 200 },
    ])
  })

  it('落点正好是午夜时整段仍算前一天', () => {
    const from = at(23, 59, 59, 999)
    const to = startOfLocalDay(new Date(2026, 9, 13, 10, 0).getTime())
    expect(splitAcrossLocalDays(from, to, 1)).toEqual([{ day: '2026-10-12', ms: 1 }])
  })

  /**
   * 各桶之和必须**严格等于** delta。按比例切最容易在这里丢一两毫秒，
   * 而每 30 秒一次、一天几十次，丢的量是会被用户看见的。
   */
  it('跨天时各桶之和严格等于走过的时长', () => {
    const from = at(23, 59, 50, 1)
    const to = new Date(2026, 9, 13, 0, 0, 7, 3).getTime()
    for (const delta of [1, 2, 3, 7, 999, 1001, 16_999, 17_003]) {
      const parts = splitAcrossLocalDays(from, to, delta)
      expect(parts.reduce((a, p) => a + p.ms, 0)).toBe(delta)
      expect(parts.every((p) => p.ms > 0)).toBe(true)
    }
  })

  /**
   * 实践中单跳上限（5 分钟）让一跳最多跨一个午夜，但区间定义上不该有这个前提。
   */
  it('跨多个午夜就分成多桶，顺序是日期升序', () => {
    const from = at(23, 0)
    const to = new Date(2026, 9, 15, 1, 0).getTime()
    const parts = splitAcrossLocalDays(from, to, 50 * HOUR)

    expect(parts.map((p) => p.day)).toEqual(['2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15'])
    expect(parts.reduce((a, p) => a + p.ms, 0)).toBe(50 * HOUR)
  })

  /**
   * 系统对时 / 改时区 / 手动改系统时间都可能让墙钟往回跳。
   * 按比例切会得到**负数桶**，而负数进了库就是把那一天的记录往回扣。
   */
  it('墙钟往回跳时整段记到落点那一天，不产生负数', () => {
    const from = at(10)
    const to = at(9) // 墙钟倒退了一小时
    expect(splitAcrossLocalDays(from, to, 1000)).toEqual([{ day: '2026-10-12', ms: 1000 }])
  })

  it('没走过时间、或者输入不是有限数时，什么都不写', () => {
    expect(splitAcrossLocalDays(at(10), at(10, 1), 0)).toEqual([])
    expect(splitAcrossLocalDays(at(10), at(10, 1), -5)).toEqual([])
    expect(splitAcrossLocalDays(at(10), at(10, 1), Number.NaN)).toEqual([])
    expect(splitAcrossLocalDays(Number.NaN, at(10), 100)).toEqual([])
    expect(splitAcrossLocalDays(at(10), Number.NaN, 100)).toEqual([])
    expect(splitAcrossLocalDays(at(10), at(10, 1), 0.4)).toEqual([])
  })

  /**
   * 一整年每一个午夜都分得对——月末、年末、闰月都在里面。
   *
   * 这一组**跟着机器自己的时区跑**（UTC 的机器上就是 UTC），
   * 所以它证明不了夏令时那两天：那是 tests/unit/study-day-dst.test.ts
   * 的事，那个文件把时区固定在 America/Los_Angeles。
   * 两边分开，UTC 和有夏令时的时区各自都有覆盖。
   */
  it('一年里每一个午夜都分得对（本机时区）', () => {
    for (let i = 0; i < 365; i++) {
      const day = new Date(2026, 0, 1 + i)
      const next = new Date(2026, 0, 2 + i)
      const from = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59, 500)
      const to = new Date(next.getFullYear(), next.getMonth(), next.getDate(), 0, 0, 0, 500)

      const parts = splitAcrossLocalDays(from.getTime(), to.getTime(), 1000)
      expect(parts.map((p) => p.day)).toEqual([
        localDayKey(day.getTime()),
        localDayKey(next.getTime()),
      ])
      expect(parts.reduce((a, p) => a + p.ms, 0)).toBe(1000)
    }
  })
})

/**
 * 打卡面板的"近 30 天"（v2.1-M6 §9.4）。
 *
 * 这一组**跟着机器自己的时区跑**：输入一律用本地午夜构造（`new Date(y, m, d, …)`），
 * 期望值写本地日期字面量——BACKLOG #37 推荐的写法，UTC 机器和 LA 机器上都成立。
 * 夏令时那两天在 study-day-dst.test.ts，跨时区在 study-history-tz.test.ts。
 */
describe('recentDayKeys（本机时区）', () => {
  const at = (y: number, m: number, d: number, h = 12, min = 0, s = 0, ms = 0) =>
    new Date(y, m, d, h, min, s, ms).getTime()

  it('今天在最后、从早到晚、长度就是 n', () => {
    const keys = recentDayKeys(at(2026, 10, 30), 30)
    expect(keys).toHaveLength(30)
    expect(keys[29]).toBe('2026-11-30')
    expect(keys[0]).toBe('2026-11-01')
    expect([...keys].sort()).toEqual(keys)
    expect(new Set(keys).size).toBe(30)
  })

  it('n = 1 只有今天', () => {
    expect(recentDayKeys(at(2026, 10, 30), 1)).toEqual(['2026-11-30'])
  })

  it('恰好午夜那一刻已经是新的一天', () => {
    const keys = recentDayKeys(at(2026, 10, 30, 0, 0, 0, 0), 3)
    expect(keys).toEqual(['2026-11-28', '2026-11-29', '2026-11-30'])
  })

  it('午夜前 1ms 还是当天', () => {
    expect(recentDayKeys(at(2026, 10, 30, 23, 59, 59, 999), 2)).toEqual([
      '2026-11-29',
      '2026-11-30',
    ])
    // 下一毫秒就是 12-01：跨月那一下
    expect(recentDayKeys(at(2026, 11, 1, 0, 0, 0, 0), 2)).toEqual(['2026-11-30', '2026-12-01'])
  })

  it('跨月：3 月 1 日往回跨过 2 月（平年 28 天）', () => {
    const keys = recentDayKeys(at(2026, 2, 1), 30)
    expect(keys[29]).toBe('2026-03-01')
    expect(keys[28]).toBe('2026-02-28')
    expect(keys[0]).toBe('2026-01-31')
    expect(keys).not.toContain('2026-02-29')
  })

  it('跨年', () => {
    expect(recentDayKeys(at(2027, 0, 2), 4)).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ])
  })

  it('闰年：2028-03-01 往回有 2 月 29 日', () => {
    const keys = recentDayKeys(at(2028, 2, 1), 30)
    expect(keys[29]).toBe('2028-03-01')
    expect(keys[28]).toBe('2028-02-29')
    expect(keys[0]).toBe('2028-02-01')
  })

  it('最后一个和 localDayKey 说的"今天"是同一天（库里那一行的 key 同一个出处）', () => {
    for (const t of [at(2026, 0, 1, 0, 0), at(2026, 5, 15, 23, 59, 59, 999), at(2026, 11, 31, 8)]) {
      expect(recentDayKeys(t, 30).at(-1)).toBe(localDayKey(t))
    }
  })

  it('每一个都是合法的日期 key', () => {
    for (const k of recentDayKeys(at(2026, 10, 30), 366)) expect(isStudyDay(k)).toBe(true)
  })

  it('n 不是正整数时给空数组，不抛', () => {
    for (const n of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(recentDayKeys(at(2026, 10, 30), n)).toEqual([])
    }
  })
})
