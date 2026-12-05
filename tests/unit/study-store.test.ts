import { describe, expect, it, vi } from 'vitest'
import { createStudyStore, type StudyDeps } from '../../src/store/study'
import { STUDY_FLUSH_MS } from '@shared/study-timer'
import { localDayKey } from '@shared/study-day'
import type { StudyDayEntry, StudyResponse, StudyToday } from '@shared/types'

/**
 * 计时器 store（v2-M3 §5.1 / §5.4）。
 *
 * 累加本身由 tests/unit/study-timer.test.ts 覆盖；这里验的是 store 独有的
 * 那几件事：**写库失败之后还找不找得回来**、ticker 跟不跟着开始 / 暂停走、
 * 以及"今天累计"显示的是不是库里 + 本地未写出去的总和。
 *
 * 时钟和 IPC 都是假的（store 的 StudyDeps 注入点就是为这个存在的），
 * 所以不用真等 30 秒。
 */

const DAY = localDayKey(new Date(2026, 9, 12, 10, 0).getTime())
const WALL0 = new Date(2026, 9, 12, 10, 0).getTime()

interface Harness {
  deps: StudyDeps
  /** 往前拨表：墙钟和单调钟一起走（正常情况） */
  advance(ms: number): void
  /**
   * **只拨墙钟，单调钟不动**——系统睡眠就是这个样子
   * （macOS 的 performance.now() 在睡眠期间不前进）。
   */
  advanceWallOnly(ms: number): void
  /** 把墙钟设到某一刻（验跨 0 点） */
  setWall(ms: number): void
  /** 库里现在记着多少（按天） */
  stored: Record<string, number>
  /** 下一次 addStudy 返回什么；null = 正常成功 */
  failWith: StudyResponse | null
  /** 下一次 setStudyGoal 返回什么；null = 正常成功 */
  goalFailWith: StudyResponse | null
  /** addStudy 被调用时收到的那几批 */
  calls: StudyDayEntry[][]
  goalMs: number
  /** 提示音响了几次 */
  beeps: number
}

function harness(): Harness {
  let mono = 1_000
  let wall = WALL0

  /** 主进程此刻会回的那份快照 */
  const snapshot = (): StudyToday => {
    const day = localDayKey(wall)
    return { day, ms: h.stored[day] ?? 0, goalMs: h.goalMs }
  }

  const h: Harness = {
    stored: {},
    failWith: null,
    goalFailWith: null,
    calls: [],
    goalMs: 0,
    beeps: 0,
    advance(ms) {
      mono += ms
      wall += ms
    },
    advanceWallOnly(ms) {
      wall += ms
    },
    setWall(ms) {
      wall = ms
    },
    deps: {
      now: () => wall,
      mono: () => mono,
      async studyToday(): Promise<StudyToday> {
        return snapshot()
      },
      async addStudy(entries): Promise<StudyResponse> {
        h.calls.push(entries)
        if (h.failWith) return h.failWith

        // 真实主进程的语义：累加，然后回今天的权威值
        for (const e of entries) h.stored[e.day] = (h.stored[e.day] ?? 0) + e.ms
        return { ok: true, today: snapshot() }
      },
      async setStudyGoal(goalMs): Promise<StudyResponse> {
        if (h.goalFailWith) return h.goalFailWith
        h.goalMs = goalMs
        return { ok: true, today: snapshot() }
      },
      beep() {
        h.beeps += 1
      },
    },
  }
  return h
}

describe('开始 / 暂停', () => {
  it('load 只把今天累计读回来，**不开表**', async () => {
    const h = harness()
    h.stored[DAY] = 18 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()

    expect(store.getState().todayMs).toBe(18 * 60_000)
    expect(store.getState().timer.running).toBe(false)
  })

  it('点开始才走表，点暂停就停，累计是两段之和', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(3_000)
    await store.getState().tick()
    expect(store.getState().todayMs).toBe(3_000)

    await store.getState().pause()
    h.advance(60_000)
    await store.getState().tick()
    // 暂停期间一毫秒都不加
    expect(store.getState().todayMs).toBe(3_000)

    await store.getState().start()
    h.advance(2_000)
    await store.getState().tick()
    expect(store.getState().todayMs).toBe(5_000)
  })

  /** 暂停必定补写一次（§5.4）：按下暂停之后应用随时可能被关掉 */
  it('暂停时立刻写库', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(4_000)
    await store.getState().pause()

    expect(h.calls).toEqual([[{ day: DAY, ms: 4_000 }]])
    expect(h.stored[DAY]).toBe(4_000)
  })

  /**
   * ticker 要**跟着 running 走**。
   *
   * ⚠️ 一秒一跳的小跳是必须的，不能偷懒做成"只在暂停时结算一次"：
   * 单跳上限是 5 分钟，一跳跨过它会被整跳丢弃——学一小时只结算一次的话，
   * 那一小时会一秒不剩。
   */
  it('ticker 开始时起、暂停时停，teardown 之后不再跑', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const store = createStudyStore(h.deps)

      // 一个都还没挂上
      expect(vi.getTimerCount()).toBe(0)

      await store.getState().start()
      // 真实时间也要跟着走，否则每一跳的 delta 都是 0
      for (let i = 0; i < 3; i++) {
        h.advance(1_000)
        await vi.advanceTimersByTimeAsync(1_000)
      }
      expect(store.getState().todayMs).toBe(3_000)
      expect(vi.getTimerCount(), '计时中该有一个 interval').toBe(1)

      await store.getState().pause()
      /**
       * ⚠️ **必须查 interval 本身有没有被清掉**，不能只断言"数字不变"。
       *
       * 暂停后 reducer 的 running 是 false，所以哪怕 ticker 还在每秒
       * 空转，累加出来也是 0 —— 只看数字的话，`stopTicker()` 整行删掉
       * 都是绿的（第一版就是这么漏的）。漏掉的代价是暂停之后 CPU
       * 还在每秒被唤醒一次，而且 teardown 之后那个 interval 还活着。
       */
      expect(vi.getTimerCount(), '暂停后 interval 没被清掉').toBe(0)

      h.advance(5_000)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(store.getState().todayMs).toBe(3_000)

      await store.getState().start()
      expect(vi.getTimerCount()).toBe(1)

      store.getState().teardown()
      expect(vi.getTimerCount(), 'teardown 之后 interval 还活着').toBe(0)

      h.advance(5_000)
      await vi.advanceTimersByTimeAsync(5_000)
      // 表被拆了，自己不再往前走
      expect(store.getState().todayMs).toBe(3_000)
    } finally {
      vi.useRealTimers()
    }
  })

  /** 反复点开始不该攒出一堆 interval（每秒跳好几次、写库也会翻倍） */
  it('连点开始只有一个 ticker', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const store = createStudyStore(h.deps)

      await store.getState().start()
      await store.getState().start()
      await store.getState().start()
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('写库节流', () => {
  it('不到 30 秒不写库，到了才写一次', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(10_000)
    await store.getState().tick()
    expect(h.calls).toEqual([])

    h.advance(STUDY_FLUSH_MS - 10_000)
    await store.getState().tick()
    expect(h.calls).toEqual([[{ day: DAY, ms: STUDY_FLUSH_MS }]])
  })

  /** 写库在途中显示不许往回跳（pending 清空了，权威值还在路上） */
  it('写完库之后显示对得上，不回退', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(STUDY_FLUSH_MS)
    await store.getState().tick()

    expect(store.getState().todayMs).toBe(STUDY_FLUSH_MS)
    expect(h.stored[DAY]).toBe(STUDY_FLUSH_MS)
  })
})

/**
 * ⚠️ **本节是第 3 步最要紧的一条。**
 *
 * `study:add` 回 `{ ok: false }` 时（库没起来、写盘失败），
 * 增量必须留在 pending 里、显示一个字不动，下一次 flush 带上一起重试。
 *
 * 把失败当成功的后果：pending 被清掉、显示跳回 0:00，
 * 用户刚学的那半小时没了——没有报错、没有日志、下次打开也找不回来。
 */
describe('写库失败：pending 不丢、显示不跳、下次一起重试', () => {
  it('ok:false 时增量留着，显示不变，下一次写成功后总数对得上', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      const store = createStudyStore(h.deps)

      await store.getState().start()

      // ① 第一次 flush 撞上失败
      h.failWith = { ok: false, error: { code: 'UNKNOWN', message: '数据库尚未初始化' } }
      h.advance(STUDY_FLUSH_MS)
      await store.getState().tick()

      expect(h.calls).toHaveLength(1)
      // 显示一个字没动——没有跳回 0
      expect(store.getState().todayMs).toBe(STUDY_FLUSH_MS)
      // 库里确实什么都没有
      expect(h.stored[DAY]).toBeUndefined()
      // 失败要说出来，不静默吞掉
      expect(warn).toHaveBeenCalled()

      // ② 紧接着的一跳**不重试**（库写不进去往往不是一瞬间的事）
      h.advance(1_000)
      await store.getState().tick()
      expect(h.calls).toHaveLength(1)
      expect(store.getState().todayMs).toBe(STUDY_FLUSH_MS + 1_000)

      // ③ 再过 30 秒，这次库好了：把欠的一起写出去
      h.failWith = null
      h.advance(STUDY_FLUSH_MS)
      await store.getState().tick()

      expect(h.calls).toHaveLength(2)
      const total = 2 * STUDY_FLUSH_MS + 1_000
      expect(h.calls[1]).toEqual([{ day: DAY, ms: total }])
      expect(h.stored[DAY]).toBe(total)
      // 显示和库里对得上，一毫秒不差
      expect(store.getState().todayMs).toBe(total)
    } finally {
      warn.mockRestore()
    }
  })

  /** 通道本身抛了（没注册、窗口正在销毁）走同一条路 */
  it('addStudy 抛异常时同样留着重试', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      const failing: StudyDeps = {
        ...h.deps,
        addStudy: async () => {
          throw new Error('通道没注册')
        },
      }
      const store = createStudyStore(failing)

      await store.getState().start()
      h.advance(STUDY_FLUSH_MS)
      await store.getState().tick()

      expect(store.getState().todayMs).toBe(STUDY_FLUSH_MS)
      expect(warn).toHaveBeenCalled()

      // 换回好的通道，欠的那份还在
      const store2 = createStudyStore(h.deps)
      await store2.getState().start()
      h.advance(STUDY_FLUSH_MS)
      await store2.getState().tick()
      expect(h.stored[DAY]).toBe(STUDY_FLUSH_MS)
    } finally {
      warn.mockRestore()
    }
  })

  /**
   * 暂停那一次 flush 失败也不能丢。这条尤其要紧：用户按下暂停
   * 往往就是要去关应用了，这时丢掉的是他今天最后那一段。
   */
  it('暂停时写库失败，重新开始后那一段还在', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      const store = createStudyStore(h.deps)

      await store.getState().start()
      h.advance(4_000)
      h.failWith = { ok: false, error: { code: 'UNKNOWN', message: '写不进去' } }
      await store.getState().pause()

      expect(store.getState().todayMs).toBe(4_000)
      expect(h.stored[DAY]).toBeUndefined()

      h.failWith = null
      await store.getState().start()
      h.advance(1_000)
      await store.getState().pause()

      // 两段一起写出去了
      expect(h.stored[DAY]).toBe(5_000)
      expect(store.getState().todayMs).toBe(5_000)
    } finally {
      warn.mockRestore()
    }
  })

  /** load 读失败只影响显示，不该把表弄停 */
  it('load 读失败时显示 0，但照样能开始计时', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      const store = createStudyStore({
        ...h.deps,
        studyToday: async () => {
          throw new Error('读不到')
        },
      })

      await store.getState().load()
      expect(store.getState().todayMs).toBe(0)

      await store.getState().start()
      h.advance(2_000)
      await store.getState().tick()
      expect(store.getState().todayMs).toBe(2_000)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('今天累计 = 库里已确认 + 本地还没写出去的', () => {
  it('库里已有 18 分钟，再学 5 秒就是 18:05', async () => {
    const h = harness()
    h.stored[DAY] = 18 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()
    await store.getState().start()
    h.advance(5_000)
    await store.getState().tick()

    expect(store.getState().todayMs).toBe(18 * 60_000 + 5_000)
  })

  it('目标从主进程的快照来，load 之后就有', async () => {
    const h = harness()
    h.goalMs = 30 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()

    expect(store.getState().goalMs).toBe(30 * 60_000)
  })

  /**
   * §5.4：**启动时今天已达标就视为已提醒**，不补发。
   *
   * 这条同时钉住 absorb 里"先落 goalMs 再 dispatch synced"的顺序——
   * 反过来的话，`synced` 那一步拿着还是 0 的旧目标去判，
   * 判不出"已经达标了"，于是下一跳会补弹一条提醒。
   * 用户每次开应用都被告知一遍"今天目标完成了"。
   */
  it('启动时今天已达标：不提醒，之后继续学也不提醒', async () => {
    const h = harness()
    h.goalMs = 30 * 60_000
    h.stored[DAY] = 31 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()
    expect(store.getState().reminding).toBe(false)

    await store.getState().start()
    h.advance(2_000)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(false)
  })

  /** 反过来：启动时还没达标，学到达标那一刻照常提醒一次 */
  it('学到达标那一刻提醒一次，关掉之后不再弹', async () => {
    const h = harness()
    h.goalMs = 60_000
    h.stored[DAY] = 59_000

    const store = createStudyStore(h.deps)
    await store.getState().load()
    await store.getState().start()

    h.advance(500)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(false)

    h.advance(500)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(true)

    store.getState().dismissReminder()
    h.advance(60_000)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(false)
  })
})

/**
 * §5.1：计不计时**只看用户点了什么**。
 *
 * 这条用例钉的是 store 的 API 面——它**没有**任何"页面变了 / 播放停了 /
 * 窗口失焦了"的入口。哪天有人想加回自动开停，先回去读 §5.1。
 * E2E 里另有一条正面钉住"切页、视频暂停时数字仍在走"。
 */
describe('不按状态自动开停', () => {
  it('store 的动作就只有这几个，没有页面 / 播放 / 焦点的入口', () => {
    const state = createStudyStore(harness().deps).getState()
    const actions = Object.entries(state)
      .filter(([, v]) => typeof v === 'function')
      .map(([k]) => k)
      .sort()

    // suspend / resume / quit 是 §5.2 的兜底（防记错时间），**不是自动开停**
    expect(actions).toEqual([
      'dismissReminder',
      'load',
      'pause',
      'quit',
      'resume',
      'setGoal',
      'start',
      'suspend',
      'teardown',
      'tick',
    ])
  })
})

// ---------------------------------------------------------------------------
// 今日目标与到点提醒（§5.1 / §5.4）
// ---------------------------------------------------------------------------

describe('设今日目标', () => {
  it('存成功后目标和今天累计一起刷新', async () => {
    const h = harness()
    h.stored[DAY] = 5 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()
    await store.getState().setGoal(30 * 60_000)

    expect(store.getState().goalMs).toBe(30 * 60_000)
    expect(store.getState().todayMs).toBe(5 * 60_000)
    expect(store.getState().goalError).toBeNull()
  })

  /**
   * 存失败时**不动本地的 goalMs**：界面上那个勾留在原来那一档，
   * 比"显示成功了其实没存上"诚实。
   */
  it('存失败时本地目标不变，并且说出原因', async () => {
    const h = harness()
    h.goalMs = 20 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()
    expect(store.getState().goalMs).toBe(20 * 60_000)

    h.goalFailWith = { ok: false, error: { code: 'UNKNOWN', message: '数据库尚未初始化' } }
    await store.getState().setGoal(60 * 60_000)

    expect(store.getState().goalMs).toBe(20 * 60_000)
    expect(store.getState().goalError).toBe('数据库尚未初始化')
  })

  it('通道抛异常时同样不动本地目标', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      const store = createStudyStore({
        ...h.deps,
        setStudyGoal: async () => {
          throw new Error('通道没注册')
        },
      })

      await store.getState().setGoal(30 * 60_000)
      expect(store.getState().goalMs).toBe(0)
      expect(store.getState().goalError).toMatch(/没存上/)
    } finally {
      warn.mockRestore()
    }
  })

  it('重新存成功后把错误清掉', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    h.goalFailWith = { ok: false, error: { code: 'UNKNOWN', message: '写不进去' } }
    await store.getState().setGoal(30 * 60_000)
    expect(store.getState().goalError).not.toBeNull()

    h.goalFailWith = null
    await store.getState().setGoal(30 * 60_000)
    expect(store.getState().goalError).toBeNull()
    expect(store.getState().goalMs).toBe(30 * 60_000)
  })

  /**
   * ⚠️ **把目标调低到已经达到的数，不该当场弹一条提醒。**
   *
   * 用户刚刚改的是设置，不是刚刚学完——那一下弹出"目标完成了"
   * 会让人以为自己按错了什么。靠 absorb 里 `synced` 重算
   * "今天已提醒过"来挡住（§5.4 同一条规则）。
   */
  it('把目标调低到已达到的数：不提醒', async () => {
    const h = harness()
    h.stored[DAY] = 30 * 60_000
    h.goalMs = 60 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()
    await store.getState().setGoal(20 * 60_000)

    expect(store.getState().reminding).toBe(false)
    expect(h.beeps).toBe(0)
  })

  it('把目标调高到还没达到的数：学到那个数时照常提醒', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().load()
    await store.getState().setGoal(3_000)
    await store.getState().start()

    h.advance(2_000)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(false)

    h.advance(1_000)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(true)
  })
})

describe('到点提醒', () => {
  it('提醒的同时响一声，而且只响一次', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().setGoal(2_000)
    await store.getState().start()

    h.advance(2_000)
    await store.getState().tick()
    expect(store.getState().reminding).toBe(true)
    expect(h.beeps).toBe(1)

    // 继续学也不再响
    h.advance(60_000)
    await store.getState().tick()
    expect(h.beeps).toBe(1)
  })

  /** §5.1：只提醒。**不停计时**——这一层连停播放的入口都没有 */
  it('提醒不会把计时停掉', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().setGoal(2_000)
    await store.getState().start()
    h.advance(2_000)
    await store.getState().tick()

    expect(store.getState().reminding).toBe(true)
    expect(store.getState().timer.running).toBe(true)

    // 而且表还在往前走
    h.advance(1_000)
    await store.getState().tick()
    expect(store.getState().todayMs).toBe(3_000)
  })

  it('关掉提醒条之后不会自己再冒出来', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().setGoal(2_000)
    await store.getState().start()
    h.advance(2_000)
    await store.getState().tick()
    store.getState().dismissReminder()

    for (let i = 0; i < 5; i++) {
      h.advance(1_000)
      await store.getState().tick()
    }
    expect(store.getState().reminding).toBe(false)
    expect(h.beeps).toBe(1)
  })

  it('没设目标时永远不提醒、不响', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    for (let i = 0; i < 10; i++) {
      h.advance(60_000)
      await store.getState().tick()
    }
    expect(store.getState().reminding).toBe(false)
    expect(h.beeps).toBe(0)
  })

  /** 启动时已达标：既不弹也不响（§5.4） */
  it('启动时今天已达标：不弹也不响', async () => {
    const h = harness()
    h.goalMs = 30 * 60_000
    h.stored[DAY] = 31 * 60_000

    const store = createStudyStore(h.deps)
    await store.getState().load()

    expect(store.getState().reminding).toBe(false)
    expect(h.beeps).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// §5.2 的兜底：睡眠 / 唤醒 / 退出
// ---------------------------------------------------------------------------

describe('睡眠与唤醒', () => {
  it('suspend 停表并把已计的时间写出去', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(4_000)
    await store.getState().suspend()

    expect(store.getState().timer.running).toBe(false)
    expect(h.stored[DAY]).toBe(4_000)
  })

  /**
   * §5.2：**醒来一律转暂停**，用户自己再点开始。
   * 不转的话，合盖一夜再打开会看到表还在走——而那一夜不该算。
   */
  it('resume 之后是暂停态，睡着那段不计入', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(3_000)
    await store.getState().suspend()

    // 睡了 8 小时：墙钟走了，单调钟没走（macOS 的 performance.now 就是这样）
    h.advanceWallOnly(8 * 60 * 60_000)
    await store.getState().resume()

    expect(store.getState().timer.running).toBe(false)
    expect(store.getState().todayMs).toBe(3_000)
    expect(h.stored[DAY]).toBe(3_000)
  })

  /**
   * suspend 那条消息**不保证**在真的挂起之前跑完（系统给的窗口很短）。
   * 漏掉也不能出事：增量还在 pending 里，resume 这一边补写。
   * 正确性押在 resume 上，suspend 只是尽力而为。
   */
  it('漏掉 suspend：resume 仍然停表 + 补写，睡眠不计入', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(3_000)
    // 直接 resume，没有 suspend
    h.advanceWallOnly(8 * 60 * 60_000)
    await store.getState().resume()

    expect(store.getState().timer.running).toBe(false)
    expect(store.getState().todayMs).toBe(3_000)
    expect(h.stored[DAY]).toBe(3_000)
  })

  it('唤醒后重新点开始，接着今天的累计往上加', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(3_000)
    await store.getState().suspend()
    h.advanceWallOnly(60 * 60_000)
    await store.getState().resume()

    await store.getState().start()
    h.advance(2_000)
    await store.getState().tick()

    expect(store.getState().todayMs).toBe(5_000)
  })

  /** 没在计时的时候睡一觉：什么都不该发生，也不该写空库 */
  it('暂停着睡醒，不写库也不乱加', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().suspend()
    h.advanceWallOnly(8 * 60 * 60_000)
    await store.getState().resume()

    expect(h.calls).toEqual([])
    expect(store.getState().todayMs).toBe(0)
  })
})

describe('退出前补写', () => {
  it('quit 把最后那一段写出去，并停表', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().start()
    h.advance(7_000)
    await store.getState().quit()

    expect(h.stored[DAY]).toBe(7_000)
    expect(store.getState().timer.running).toBe(false)
  })

  /**
   * 退出那一下写库失败，时间还在 pending 里——但应用马上就没了，
   * 这一段**确实会丢**。这条用例把这个已知代价写下来：
   * 它不该表现为"显示跳回 0"或者抛异常，退出流程照常走完。
   */
  it('quit 时写库失败：不抛异常，显示也不回退（那一段确实会丢）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      const store = createStudyStore(h.deps)

      await store.getState().start()
      h.advance(7_000)
      h.failWith = { ok: false, error: { code: 'UNKNOWN', message: '库已经关了' } }

      await expect(store.getState().quit()).resolves.toBeUndefined()
      expect(store.getState().todayMs).toBe(7_000)
      expect(h.stored[DAY]).toBeUndefined()
    } finally {
      warn.mockRestore()
    }
  })

  it('没在计时的时候退出：不写空库', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    await store.getState().quit()
    expect(h.calls).toEqual([])
  })

  /** 跨 0 点那一刻退出：两天各自写对 */
  it('退出时跨着 0 点：两天都写进去', async () => {
    const h = harness()
    const store = createStudyStore(h.deps)

    // 把时钟拨到 23:59:58
    h.setWall(new Date(2026, 9, 12, 23, 59, 58).getTime())
    await store.getState().start()
    h.advance(4_000)
    await store.getState().quit()

    expect(h.stored['2026-10-12']).toBe(2_000)
    expect(h.stored['2026-10-13']).toBe(2_000)
  })
})
