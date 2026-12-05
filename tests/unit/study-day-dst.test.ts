import { afterAll, describe, expect, it } from 'vitest'
import {
  localDayKey,
  recentDayKeys,
  splitAcrossLocalDays,
  startOfLocalDay,
} from '@shared/study-day'

/**
 * 跨 0 点拆分在**夏令时**那两天也要对（v2-M3 §5.2）。
 *
 * ## 为什么单独一个文件
 *
 * 这一组必须跑在一个**真有夏令时**的时区里。放在 study-day.test.ts 里
 * 跟着机器的时区跑的话，在 UTC 的机器上它会绿着放过"用 +24h 找下一个午夜"
 * 这个 bug——本机是 America/Los_Angeles 所以当时红了，但那是运气。
 *
 * 固定时区用的是**模块顶层赋值**（Node 16+ 会据此重置缓存的时区，
 * 本机 Node 24 实测 UTC → LA 当场生效），并在文件末尾还原，
 * 不影响同一个 worker 里后面跑的别的文件。
 *
 * ⚠️ 还原之后别的文件照常用机器自己的时区——`study-day.test.ts` 里那一组
 * 刻意保持"跟着机器时区跑"，这样 UTC 和 LA 两种环境各自都有覆盖。
 *
 * ## 哨兵
 *
 * 每条用例内部都断言那一天**真的是 23 / 25 小时**。少了这一步，
 * 哪天 Node / vitest 不再认运行期改 TZ，这些用例会变成"什么都没验的绿"——
 * 而那正是本文件存在的理由。
 */

const TZ = 'America/Los_Angeles'
const ORIGINAL_TZ = process.env.TZ
process.env.TZ = TZ

afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

const HOUR = 60 * 60 * 1000

/** 这一天（本地）有多少毫秒长。夏令时那两天是 23 / 25 小时 */
function dayLengthMs(year: number, month: number, day: number): number {
  return (
    startOfLocalDay(new Date(year, month, day + 1, 12).getTime()) -
    startOfLocalDay(new Date(year, month, day, 12).getTime())
  )
}

/** 2026 年 LA 的两个夏令时转换日：3-8 跳过一小时，11-1 多出一小时 */
const SPRING = { year: 2026, month: 2, day: 8, hours: 23 }
const FALL = { year: 2026, month: 10, day: 1, hours: 25 }

describe('固定时区的哨兵', () => {
  it(`时区真的固定在 ${TZ} 了`, () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(TZ)
  })

  it('这两天确实不是 24 小时（否则下面几条等于没验）', () => {
    expect(dayLengthMs(SPRING.year, SPRING.month, SPRING.day)).toBe(SPRING.hours * HOUR)
    expect(dayLengthMs(FALL.year, FALL.month, FALL.day)).toBe(FALL.hours * HOUR)
  })
})

describe('夏令时那两天的午夜', () => {
  /**
   * 关键的那个午夜是**短/长的那一天结束时**的午夜。
   *
   * 用 `startOfLocalDay + 24h` 找它的话：
   *   · 23 小时那天 → 算出来晚一小时，午夜前的最后一小时被记到前一天；
   *   · 25 小时那天 → 算出来早一小时，而且落在 cursor 之前（会原地打转）。
   */
  for (const { year, month, day, hours } of [SPRING, FALL]) {
    it(`${hours} 小时那天（${year}-${month + 1}-${day}）结束时的午夜分得对`, () => {
      // 先确认这一天真是 23 / 25 小时——哨兵，不能让它变成一条空用例
      expect(dayLengthMs(year, month, day)).toBe(hours * HOUR)

      const from = new Date(year, month, day, 23, 59, 59, 500).getTime()
      const to = new Date(year, month, day + 1, 0, 0, 0, 500).getTime()

      const parts = splitAcrossLocalDays(from, to, 1000)

      expect(parts.map((p) => p.day)).toEqual([
        localDayKey(from),
        localDayKey(new Date(year, month, day + 1, 12).getTime()),
      ])
      expect(parts).toEqual([
        { day: localDayKey(from), ms: 500 },
        { day: localDayKey(to), ms: 500 },
      ])
    })
  }

  /**
   * 转换时刻本身（凌晨两点）**不是**一天的边界：钟面跳过 / 重复一小时，
   * 但那一跳仍然只属于同一天。
   *
   * 这两条顺带钉住"**钟面读数差不是时长**"：
   *   · 春季 01:59:30 → 03:01:30，钟面差 62 分钟，真实只过了 **2 分钟**；
   *   · 秋季 00:59:30 → 02:01:30，钟面差 62 分钟，真实过了 **2 小时 2 分钟**。
   * 谁要是拿钟面字段去算时长，这一天就会多记或少记一小时。
   */
  it('春季跳过的那一小时：钟面差 62 分钟，真实只过了 2 分钟，同一天一桶', () => {
    const from = new Date(SPRING.year, SPRING.month, SPRING.day, 1, 59, 30).getTime()
    const to = new Date(SPRING.year, SPRING.month, SPRING.day, 3, 1, 30).getTime()

    // 哨兵：钟面从 1 点跳到 3 点，而真实只过了 2 分钟——这一天确实跳过了一小时
    expect(new Date(to).getHours() - new Date(from).getHours()).toBe(2)
    expect(to - from).toBe(2 * 60_000)

    expect(splitAcrossLocalDays(from, to, 2 * 60_000)).toEqual([
      { day: '2026-03-08', ms: 2 * 60_000 },
    ])
  })

  it('秋季重复的那一小时：钟面差 62 分钟，真实过了 2 小时 2 分钟，同一天一桶', () => {
    const from = new Date(FALL.year, FALL.month, FALL.day, 0, 59, 30).getTime()
    const to = new Date(FALL.year, FALL.month, FALL.day, 2, 1, 30).getTime()

    expect(new Date(to).getHours() - new Date(from).getHours()).toBe(2)
    expect(to - from).toBe(2 * HOUR + 2 * 60_000)

    expect(splitAcrossLocalDays(from, to, 2 * HOUR + 2 * 60_000)).toEqual([
      { day: '2026-11-01', ms: 2 * HOUR + 2 * 60_000 },
    ])
  })

  it('转换日前后几天的午夜也都对，一毫秒不丢', () => {
    for (const { year, month, day } of [SPRING, FALL]) {
      for (let offset = -2; offset <= 2; offset++) {
        const base = new Date(year, month, day + offset, 12)
        const from = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 23, 59, 58).getTime()
        const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 12)
        const to = new Date(next.getFullYear(), next.getMonth(), next.getDate(), 0, 0, 2).getTime()

        const parts = splitAcrossLocalDays(from, to, 4_000)
        expect(parts.map((p) => p.day)).toEqual([
          localDayKey(base.getTime()),
          localDayKey(next.getTime()),
        ])
        expect(parts.reduce((a, p) => a + p.ms, 0)).toBe(4_000)
      }
    }
  })
})

/**
 * 打卡面板的"近 30 天"跨过夏令时那两天（v2.1-M6 §9.4，K2 那一刀）。
 *
 * 用 `now - i * 24h` 往回推的话：
 *   · 春季（23 小时那天）：从 03-09 00:30 减 24 小时落在 03-07 23:30，**03-08 被跳过**；
 *   · 秋季（25 小时那天）：从 11-02 **23:30** 减 24 小时是 11-01 23:30，再减 24 小时是
 *     11-01 00:30，**11-01 出现两次**。
 *
 * ⚠️ 秋季的出发点必须在**回拨日之后那天的最后一小时**。§9.4 原来写的 `11-02 00:30`
 * 减 24 小时是 11-01 01:30、再减是 10-31 01:30，一天不重——K2 那一刀会绿着放过去
 * （2026-12-02 M6-1 实现时发现，Xixi 同意改）。下面的哨兵就是为了不再犯这个错：
 * 每组先证明"朴素写法在这个出发点上**真的**会错"，再验 recentDayKeys 不错。
 */
describe('recentDayKeys 跨过夏令时那两天', () => {
  const DAY = 24 * HOUR

  /** 朴素写法——只给哨兵用，证明出发点选得对 */
  const naive = (now: number, n: number) =>
    Array.from({ length: n }, (_, i) => localDayKey(now - (n - 1 - i) * DAY))

  /**
   * `a` 的下一个日历日是不是 `b`。纯日历运算，走 UTC 拼回字符串，
   * 不经过被测函数、也不受本文件固定的时区影响。
   */
  const isNextDay = (a: string, b: string) => {
    const [y, m, d] = a.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10) === b
  }

  const expectConsecutive = (keys: string[]) => {
    for (let i = 1; i < keys.length; i++) {
      expect(isNextDay(keys[i - 1], keys[i]), `${keys[i - 1]} → ${keys[i]}`).toBe(true)
    }
  }

  it('春季：从 2026-03-09 00:30 往回 30 天，03-08 在里面', () => {
    const now = new Date(2026, 2, 9, 0, 30).getTime()

    // 哨兵：朴素写法在这里确实漏掉 03-08（否则这条用例抓不住 K2）
    expect(naive(now, 30)).not.toContain('2026-03-08')

    const keys = recentDayKeys(now, 30)
    expect(keys).toHaveLength(30)
    expect(new Set(keys).size).toBe(30)
    expect(keys).toContain('2026-03-08')
    expect(keys[0]).toBe('2026-02-08')
    expect(keys[29]).toBe('2026-03-09')
    expectConsecutive(keys)
  })

  it('秋季：从 2026-11-02 23:30 往回 30 天，11-01 只出现一次', () => {
    const now = new Date(2026, 10, 2, 23, 30).getTime()

    // 哨兵：朴素写法在这里确实把 11-01 数了两次
    expect(naive(now, 30).filter((k) => k === '2026-11-01')).toHaveLength(2)

    const keys = recentDayKeys(now, 30)
    expect(keys).toHaveLength(30)
    expect(new Set(keys).size).toBe(30)
    expect(keys.filter((k) => k === '2026-11-01')).toHaveLength(1)
    expect(keys[0]).toBe('2026-10-04')
    expect(keys[29]).toBe('2026-11-02')
    expectConsecutive(keys)
  })
})
