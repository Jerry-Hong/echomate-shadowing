import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { writeStudyGoalMs } from '../../electron/main/services/settings'
import {
  addStudyMs,
  clearAllStudy,
  readStudyHistory,
  readStudyMs,
  readStudyTotal,
  studyAdd,
  studyClear,
  studyHistory,
  studySetGoal,
  studyToday,
  studyTotal,
} from '../../electron/main/services/study'

/** `study_days` 表的 SQL 语义（v2-M3 §5.4）。跨进程那一层由 tests/e2e/study.spec.ts 覆盖 */

const NOW = 1_700_000_000_000
const DAY = '2026-10-12'
const NEXT = '2026-10-13'

let dir: string
let db: Db

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-study-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const rows = () =>
  db.prepare('SELECT day, ms, updated_at FROM study_days ORDER BY day').all() as Array<{
    day: string
    ms: number
    updated_at: number
  }>

describe('addStudyMs / readStudyMs', () => {
  it('空库里任何一天都是 0，不是 null', () => {
    expect(readStudyMs(db, DAY)).toBe(0)
  })

  it('写进去就读得回来，updated_at 跟着写', () => {
    expect(addStudyMs(db, [{ day: DAY, ms: 30_000 }], NOW)).toBe(1)

    expect(readStudyMs(db, DAY)).toBe(30_000)
    expect(rows()).toEqual([{ day: DAY, ms: 30_000, updated_at: NOW }])
  })

  /**
   * **最要紧的一条。** 写成覆盖的话，每 30 秒一次的增量会让一天的累计
   * 永远停在 30 秒左右，而且一声不响——界面上表现为"学了一上午还是 0:30"。
   */
  it('同一天写多次是累加，不是覆盖', () => {
    addStudyMs(db, [{ day: DAY, ms: 30_000 }], NOW)
    addStudyMs(db, [{ day: DAY, ms: 30_000 }], NOW + 30_000)
    addStudyMs(db, [{ day: DAY, ms: 1_234 }], NOW + 60_000)

    expect(readStudyMs(db, DAY)).toBe(61_234)
    // 最后一次的时间
    expect(rows()[0].updated_at).toBe(NOW + 60_000)
  })

  /** 跨 0 点那一跳同时带两天进来（§5.2），两天各自累加、互不影响 */
  it('一次写两天就落两行', () => {
    addStudyMs(db, [{ day: DAY, ms: 1_800 }, { day: NEXT, ms: 200 }], NOW)

    expect(rows().map((r) => [r.day, r.ms])).toEqual([
      [DAY, 1_800],
      [NEXT, 200],
    ])
  })

  it('两天里有一天已经有记录时，只给那一天加上去', () => {
    addStudyMs(db, [{ day: DAY, ms: 5_000 }], NOW)
    addStudyMs(db, [{ day: DAY, ms: 1_800 }, { day: NEXT, ms: 200 }], NOW + 1)

    expect(readStudyMs(db, DAY)).toBe(6_800)
    expect(readStudyMs(db, NEXT)).toBe(200)
  })

  it('毫秒带小数时向下取整，不让 SQLite 存个浮点进去', () => {
    addStudyMs(db, [{ day: DAY, ms: 999.7 }], NOW)
    expect(readStudyMs(db, DAY)).toBe(999)
  })
})

describe('入参一律当不可信', () => {
  it('日期不是一天的、毫秒不是正有限数的，一条都不写', () => {
    const bad: unknown[] = [
      { day: '2026-13-45', ms: 1_000 }, // 形状对、不是任何一天
      { day: '2026-10-1', ms: 1_000 },
      { day: 20261012, ms: 1_000 },
      { day: DAY, ms: 0 },
      { day: DAY, ms: -5_000 }, // 负数会把记录往回扣
      { day: DAY, ms: Number.NaN },
      { day: DAY, ms: Number.POSITIVE_INFINITY },
      { day: DAY, ms: '1000' },
      { day: DAY },
      { ms: 1_000 },
      null,
      undefined,
      'nope',
      42,
      [],
    ]

    expect(addStudyMs(db, bad, NOW)).toBe(0)
    expect(rows()).toEqual([])
  })

  /** 一次增量最多就是一整天，比这还大只能是算错了（或者有人手搓 IPC） */
  it('单条超过一整天的拒掉', () => {
    const DAY_MS = 24 * 60 * 60 * 1000
    expect(addStudyMs(db, [{ day: DAY, ms: DAY_MS + 1 }], NOW)).toBe(0)
    expect(addStudyMs(db, [{ day: DAY, ms: DAY_MS }], NOW)).toBe(1)
    expect(readStudyMs(db, DAY)).toBe(DAY_MS)
  })

  /**
   * 坏的跳过、好的照常写——不整批拒绝。
   * 时间是累加出来的，为了一条坏数据把用户真学的那几分钟一起丢掉，
   * 代价明显更大。
   */
  it('一批里混了坏数据时，合法的那几条照常写进去', () => {
    expect(
      addStudyMs(db, [{ day: DAY, ms: 1_000 }, { day: 'oops', ms: 5 }, { day: NEXT, ms: 2_000 }], NOW),
    ).toBe(2)

    expect(rows().map((r) => [r.day, r.ms])).toEqual([
      [DAY, 1_000],
      [NEXT, 2_000],
    ])
  })

  it('空数组不写库也不报错', () => {
    expect(addStudyMs(db, [], NOW)).toBe(0)
    expect(rows()).toEqual([])
  })

  it('读一个不是日期的 key 时给 0，不去查库也不抛', () => {
    expect(readStudyMs(db, 'not-a-day')).toBe(0)
  })
})

/**
 * 学习时长和"看了哪个视频"无关：删视频（videos:remove）不该让它少一分钟。
 * 表上刻意没有任何外键，这条用例把这个承诺钉住。
 */
describe('和别的表互不干扰', () => {
  it('study_days 不挂外键，删视频不影响它', () => {
    const cols = db.pragma('foreign_key_list(study_days)') as unknown[]
    expect(cols).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 三条通道的本体
// ---------------------------------------------------------------------------

describe('库没起来时：读给零，写报失败', () => {
  /**
   * ⚠️ **本节最要紧的一条。**
   *
   * 回一个零快照冒充成功的后果：渲染层把它当作今天的权威值，
   * 并据此清掉本地还没写出去的增量（study-timer.ts 的 `synced`）——
   * 计时器当场跳回 0:00，用户刚学的那半小时被悄悄丢掉，
   * 没有报错、没有日志、下次打开也找不回来。
   *
   * 报失败之后渲染层走 `flush-failed`，增量留在 pending 里下次重写。
   */
  it('study:add 在库不可用时报失败，不回零快照', () => {
    const res = studyAdd(null, [{ day: DAY, ms: 30_000 }], NOW, DAY)

    expect(res.ok).toBe(false)
    // 形状要和 v0 的判别联合一致（CaptionsResponse / ReviewGradeResponse）
    expect(res.ok === false && res.error.code).toBe('UNKNOWN')
    expect(res.ok === false && res.error.message).toMatch(/没有写进去/)
    // 绝不能带一个 today 回去：渲染层只看 ok，但万一有人读了它就会清掉 pending
    expect('today' in res).toBe(false)
  })

  /** 同一条标准：用户刚选的 30 分钟不能当场弹回"不设目标"却不说为什么 */
  it('study:setGoal 在库不可用时报失败，不回零快照', () => {
    const res = studySetGoal(null, 30 * 60_000, DAY)

    expect(res.ok).toBe(false)
    expect('today' in res).toBe(false)
  })

  /**
   * 读不一样：库没起来就显示 0:00，这条路上**没有东西会被丢掉**——
   * 渲染层手里的 pending 一个字不动。同 videos:list 给空列表。
   */
  it('study:today 在库不可用时给零快照（不是报错）', () => {
    expect(studyToday(null, DAY)).toEqual({ day: DAY, ms: 0, goalMs: 0 })
  })
})

describe('三条通道的成功路径', () => {
  it('add 成功后带回今天的权威值', () => {
    const res = studyAdd(db, [{ day: DAY, ms: 30_000 }], NOW, DAY)
    expect(res).toEqual({ ok: true, today: { day: DAY, ms: 30_000, goalMs: 0 } })
  })

  it('add 的回执永远回答"今天多少"，不是这一批的总和', () => {
    const other = '2026-01-02'
    const res = studyAdd(db, [{ day: other, ms: 1_800 }, { day: DAY, ms: 200 }], NOW, DAY)

    expect(res.ok && res.today.ms).toBe(200)
    expect(readStudyMs(db, other)).toBe(1_800)
  })

  it('setGoal 成功后带回今天 + 新目标', () => {
    addStudyMs(db, [{ day: DAY, ms: 5_000 }], NOW)
    const res = studySetGoal(db, 20 * 60_000, DAY)

    expect(res).toEqual({ ok: true, today: { day: DAY, ms: 5_000, goalMs: 20 * 60_000 } })
  })

  /**
   * 非数组入参**不算失败**：库是好的，这一批只是没东西可写。
   * 报失败的话渲染层会把一批正常的增量永远留在 pending 里反复重试。
   */
  it('add 收到非数组时仍是 ok，但一个字都不写', () => {
    addStudyMs(db, [{ day: DAY, ms: 5_000 }], NOW)
    const res = studyAdd(db, 'nope', NOW, DAY)

    expect(res.ok && res.today.ms).toBe(5_000)
    expect(rows()).toHaveLength(1)
  })
})

/**
 * 坏数据被跳过时要**说出来**。
 *
 * 这里收到坏数据只有两种可能：渲染层的累加算错了，或者有人手搓 IPC。
 * 前者是真 bug，而它在界面上只表现为"今天少记了一点时间"——
 * 一个用户永远不会报告、我们也永远查不出的症状。
 */
describe('跳过坏数据时打日志，不静默吞掉', () => {
  it('每跳过一条就 warn 一次，日志里带着那条内容', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      addStudyMs(db, [{ day: DAY, ms: 1_000 }, { day: '2026-13-45', ms: 5 }, null], NOW)

      expect(warn).toHaveBeenCalledTimes(2)
      // 带内容，不是一句"有脏数据"——不带的话日志里看不出该查什么
      const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(logged).toContain('2026-13-45')
      expect(logged).toContain('null')
    } finally {
      warn.mockRestore()
    }
  })

  it('全是好数据时一条日志都不打', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      addStudyMs(db, [{ day: DAY, ms: 1_000 }, { day: NEXT, ms: 2_000 }], NOW)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('非数组入参也会 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      studyAdd(db, 'nope', NOW, DAY)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0].join(' ')).toContain('nope')
    } finally {
      warn.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 打卡面板的三条（v2.1-M6 §9.2 / §9.3）
// ---------------------------------------------------------------------------

/** 以 `last` 结尾的 n 个连续日期，从早到晚。纯日历运算，不经过 shared/study-day.ts */
function windowEndingAt(last: string, n: number): string[] {
  const [y, m, d] = last.split('-').map(Number)
  return Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - (n - 1 - i))).toISOString().slice(0, 10),
  )
}

const TODAY = '2026-11-30'
const KEYS = windowEndingAt(TODAY, 30) // 2026-11-01 … 2026-11-30
const MIN = 60_000

const settingsRows = () =>
  db.prepare('SELECT key, value FROM settings ORDER BY key').all() as Array<{
    key: string
    value: string
  }>

/**
 * 一个"长得像真的"的库：窗口里几天、窗口外一天（31 天前）、未来一天
 * （系统时钟被往回调过，§9.0 决定 10），外加一行 `ms = 0`。
 */
function seedHistory(): void {
  addStudyMs(
    db,
    [
      { day: '2026-10-30', ms: 20 * MIN }, // 31 天前，窗口外
      { day: '2026-11-01', ms: 5 * MIN }, // 窗口第一天
      { day: '2026-11-28', ms: 41 * MIN },
      { day: TODAY, ms: 90 * MIN },
      { day: '2026-12-05', ms: 7 * MIN }, // 未来日期
    ],
    NOW,
  )
  // ms = 0 的行：走真实写入路径（0.5 过了 `> 0` 的校验，Math.floor 落成 0）
  addStudyMs(db, [{ day: '2026-11-15', ms: 0.5 }], NOW)
  expect(readStudyMs(db, '2026-11-15')).toBe(0)
  expect(rows().find((r) => r.day === '2026-11-15')).toBeDefined()
}

describe('readStudyHistory：窗口里的那几天，补满 0', () => {
  it('和 keys 等长、同序，没记录的那天是 0', () => {
    seedHistory()
    const days = readStudyHistory(db, KEYS)
    expect(days.map((d) => d.day)).toEqual(KEYS)
    expect(days.find((d) => d.day === '2026-11-01')?.ms).toBe(5 * MIN)
    expect(days.find((d) => d.day === '2026-11-28')?.ms).toBe(41 * MIN)
    expect(days.at(-1)).toEqual({ day: TODAY, ms: 90 * MIN })
    expect(days.find((d) => d.day === '2026-11-02')?.ms).toBe(0)
  })

  it('31 天前和未来日期的行不进窗口', () => {
    seedHistory()
    const days = readStudyHistory(db, KEYS).map((d) => d.day)
    expect(days).not.toContain('2026-10-30')
    expect(days).not.toContain('2026-12-05')
    // 窗口里有值的就这三天（ms = 0 那行在窗口里，但它是 0）
    expect(readStudyHistory(db, KEYS).filter((d) => d.ms > 0)).toHaveLength(3)
  })

  it('空库：一串 0', () => {
    expect(readStudyHistory(db, KEYS)).toEqual(KEYS.map((day) => ({ day, ms: 0 })))
  })

  it('空 keys：空数组，不去查库', () => {
    expect(readStudyHistory(db, [])).toEqual([])
  })
})

describe('readStudyTotal：从开始到现在', () => {
  it('ms 是全表之和，窗口外和未来日期都算', () => {
    seedHistory()
    expect(readStudyTotal(db).ms).toBe((20 + 5 + 41 + 90 + 7) * MIN)
  })

  it('days 只数 ms > 0 的行（决定 E）：ms = 0 那行不算一天', () => {
    seedHistory()
    expect(rows()).toHaveLength(6)
    expect(readStudyTotal(db).days).toBe(5)
  })

  it('空库是 0 天 0 毫秒（不是 null）', () => {
    expect(readStudyTotal(db)).toEqual({ days: 0, ms: 0 })
  })
})

describe('clearAllStudy：删全部行，今日目标保留', () => {
  function seedOthers(): void {
    writeStudyGoalMs(db, 30 * MIN)
    db.prepare("INSERT INTO settings (key, value) VALUES ('lookup.aboutMe', '我是测试')").run()
    db.prepare(
      'INSERT INTO videos (video_id, url, title, created_at) VALUES (?, ?, ?, ?)',
    ).run('vid1', 'https://www.youtube.com/watch?v=vid1', '一个视频', NOW)
  }

  /**
   * ⚠️ **本节最要紧的一条**（K1 那一刀在这里红）：今日目标存在 settings 里，
   * 清零只许动 `study_days`。目标被一起删掉，表现出来是顶栏的「/ 30 分钟」
   * 当场变回「设目标」——用户只想清记录，没想清设置（§9.3）。
   */
  it('清零后 study.timer.goalMs 那一行还在、值没变', () => {
    seedHistory()
    seedOthers()
    const before = db
      .prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'")
      .get() as { value: string }
    expect(before).toBeDefined()

    clearAllStudy(db)

    expect(
      db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get(),
    ).toEqual(before)
    expect(studyToday(db, TODAY).goalMs).toBe(30 * MIN)
  })

  it('settings 其他行、videos 一行不少', () => {
    seedHistory()
    seedOthers()
    const settingsBefore = settingsRows()
    const videosBefore = db.prepare('SELECT * FROM videos').all()
    expect(settingsBefore.length).toBeGreaterThanOrEqual(2)
    expect(videosBefore).toHaveLength(1)

    clearAllStudy(db)

    expect(settingsRows()).toEqual(settingsBefore)
    expect(db.prepare('SELECT * FROM videos').all()).toEqual(videosBefore)
  })

  it('study_days 一行不剩（含 ms = 0、窗口外、未来日期）', () => {
    seedHistory()
    clearAllStudy(db)
    expect(rows()).toEqual([])
    expect(readStudyTotal(db)).toEqual({ days: 0, ms: 0 })
  })

  it('removed 等于清之前的 total', () => {
    seedHistory()
    const before = readStudyTotal(db)
    expect(before.days).toBeGreaterThan(0)
    expect(clearAllStudy(db)).toEqual(before)
  })

  it('空库清零：removed 是 0 天 0 毫秒，不抛', () => {
    expect(clearAllStudy(db)).toEqual({ days: 0, ms: 0 })
  })

  it('清完之后照样能接着记', () => {
    seedHistory()
    clearAllStudy(db)
    addStudyMs(db, [{ day: TODAY, ms: 30_000 }], NOW)
    expect(readStudyTotal(db)).toEqual({ days: 1, ms: 30_000 })
  })
})

describe('打卡三条的通道本体：库没起来时读给零、清零报失败', () => {
  it('studyHistory(null)：补满 0，today 是最后一个', () => {
    expect(studyHistory(null, KEYS)).toEqual({
      today: TODAY,
      days: KEYS.map((day) => ({ day, ms: 0 })),
    })
  })

  it('studyTotal(null)：0 天 0 毫秒', () => {
    expect(studyTotal(null)).toEqual({ days: 0, ms: 0 })
  })

  /**
   * 写操作不许冒充成功（同 `studyAdd`）：回一个"清掉了 0 天"的成功，
   * 界面会说"已清除"，而记录一行没动，下次打开面板又全回来了。
   */
  it('studyClear(null)：ok: false，不回"清掉了 0 天"', () => {
    const res = studyClear(null)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.code).toBe('UNKNOWN')
    expect(res.error.message).toContain('没有清除')
  })

  it('成功路径：history 带 today、total 对得上、clear 回 removed', () => {
    seedHistory()
    const h = studyHistory(db, KEYS)
    expect(h.today).toBe(TODAY)
    expect(h.days).toHaveLength(30)
    expect(studyTotal(db)).toEqual({ days: 5, ms: 163 * MIN })
    expect(studyClear(db)).toEqual({ ok: true, removed: { days: 5, ms: 163 * MIN } })
    expect(rows()).toEqual([])
  })
})
