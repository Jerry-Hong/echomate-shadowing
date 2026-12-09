import { _electron, type ElectronApplication } from '@playwright/test'
import { resolve } from 'node:path'
import {
  CAPTIONS_FIXTURE,
  expect,
  readDb,
  shoot,
  test,
  unhover,
  fillUrl,
  playToEndOf,
} from './fixtures'
import type { StudyResponse, StudyToday } from '@shared/types'

/**
 * `study:add` / `study:today` / `study:setGoal` 的 IPC 契约（v2-M3 §5.4）。
 *
 * 为什么这一组是 E2E 而不是单测：要验的恰恰是**单测验不到的那几层**——
 * preload 到底有没有把这三个方法暴露出去、`ipcMain.handle` 到底有没有注册、
 * 跨进程序列化之后形状还在不在、以及"今天是哪天"在主进程里算出来的
 * 和渲染侧看到的是不是同一天。
 * services/study.ts 的 SQL 语义由 tests/unit/study.test.ts 覆盖。
 *
 * 这一组**一次网络都不打**，而且连视频都不用加载——三条通道都是纯本地查询。
 */

const ROOT = resolve(import.meta.dirname, '../..')

type Page = import('@playwright/test').Page

const addStudy = (page: Page, entries: Array<{ day: string; ms: number }>): Promise<StudyResponse> =>
  page.evaluate((e) => globalThis.window.api.addStudy(e), entries)

const studyToday = (page: Page): Promise<StudyToday> =>
  page.evaluate(() => globalThis.window.api.studyToday())

const setGoal = (page: Page, goalMs: number): Promise<StudyResponse> =>
  page.evaluate((ms) => globalThis.window.api.setStudyGoal(ms), goalMs)

/**
 * 成功时的 today；失败就让用例当场红。
 *
 * 不写成 `(res as any).today`：那样"写失败了"会表现为一条
 * `undefined` 的断言失败，看不出是通道报的失败还是数字不对。
 */
function okToday(res: StudyResponse): StudyToday {
  expect(res.ok, `期望写成功，实际 ${JSON.stringify(res)}`).toBe(true)
  if (!res.ok) throw new Error('unreachable')
  return res.today
}

/**
 * 测试这一侧的"今天"。
 *
 * 刻意**自己按本地年月日拼**，不从被测代码里 import：这条断言要证明的是
 * 主进程算出来的那一天和用户所在时区的今天是同一天，
 * 拿同一个函数去比的话，函数本身错了也照样绿。
 */
function todayHere(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const studyRows = (userDataDir: string) =>
  readDb(userDataDir, (db) =>
    db.prepare('SELECT day, ms FROM study_days ORDER BY day').all() as Array<{
      day: string
      ms: number
    }>,
  )

/** 用同一个 userData 目录再开一次应用（验"关掉再打开还在"、或换个时区启动） */
async function relaunch(
  userDataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<ElectronApplication> {
  return _electron.launch({
    args: [ROOT],
    cwd: ROOT,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      SHADOW_FAKE_DICT: '1',
      SHADOW_FAKE_LLM: 'ok',
      SHADOW_NO_NETWORK: '1',
      NODE_ENV: 'test',
      ...extraEnv,
    },
  })
}

test('preload 暴露了三个方法，空库返回今天 + 0 + 不设目标', async ({ window }) => {
  const types = await window.evaluate(() => ({
    add: typeof globalThis.window.api.addStudy,
    today: typeof globalThis.window.api.studyToday,
    goal: typeof globalThis.window.api.setStudyGoal,
  }))
  expect(types).toEqual({ add: 'function', today: 'function', goal: 'function' })

  const today = await studyToday(window)
  expect(today).toEqual({ day: todayHere(), ms: 0, goalMs: 0 })
})

/**
 * "今天"按**主进程所在时区**算，不是 UTC（§5.4）。
 *
 * ⚠️ 上面那条「空库返回今天」抓不住 UTC / 本地混用：本机是 LA，
 * 一天里有大半天 UTC 日期和本地日期恰好相同，那时 `toISOString().slice(0,10)`
 * 也是绿的。这里拿两个**相差 25 小时**的时区各启动一次主进程——
 * 任何时刻它们俩至少有一个和 UTC 不同日，所以这条在任何时刻都抓得住。
 *
 * 期望值用 `Intl` 在测试侧独立算，不从被测代码 import（同 todayHere 的理由）。
 */
test('今天按主进程所在时区算，不是 UTC', async ({ userDataDir }) => {
  // UTC+14 和 UTC-11：没有夏令时，相差 25 小时
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Niue']) {
    const app2 = await relaunch(userDataDir, { TZ: tz })
    try {
      const w2 = await app2.firstWindow()
      await w2.waitForLoadState('domcontentloaded')

      // en-CA 的 short 日期就是 YYYY-MM-DD
      const expected = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date())

      expect((await studyToday(w2)).day, tz).toBe(expected)
    } finally {
      await app2.close()
    }
  }
})

test('study:add 的返回形状：ok + 今天是哪天 / 今天多少 / 目标多少', async ({ window }) => {
  const res = await addStudy(window, [{ day: todayHere(), ms: 30_000 }])

  // 判别联合在跨进程之后还得是判别联合（v0 的 CaptionsResponse 同一形状）
  expect(Object.keys(res).sort()).toEqual(['ok', 'today'])

  const got = okToday(res)
  // 一个一个字段地钉：跨进程序列化丢字段是静默的，
  // 界面上只表现为"计时器那一格空着"
  expect(got.day).toBe(todayHere())
  expect(got.ms).toBe(30_000)
  expect(got.goalMs).toBe(0)

  // 多出来的字段也要拦住：回执背着整张表走意味着类型漂了
  expect(Object.keys(got).sort()).toEqual(['day', 'goalMs', 'ms'])
})

/**
 * **最要紧的一条。** 写成覆盖的话，每 30 秒一次的增量会让一天的累计
 * 永远停在 30 秒左右，而且一声不响。
 */
test('study:add 是累加不是覆盖，库里一天只有一行', async ({ window, userDataDir }) => {
  const day = todayHere()

  expect(okToday(await addStudy(window, [{ day, ms: 30_000 }])).ms).toBe(30_000)
  expect(okToday(await addStudy(window, [{ day, ms: 30_000 }])).ms).toBe(60_000)
  expect(okToday(await addStudy(window, [{ day, ms: 1_234 }])).ms).toBe(61_234)

  expect(studyRows(userDataDir)).toEqual([{ day, ms: 61_234 }])
})

/**
 * 跨 0 点那一跳同时带两天进来（§5.2）。这是"跨天"这件事的 IPC 那一半——
 * 拆分本身由 tests/unit/study-day.test.ts 覆盖。
 */
test('一次带两天就落两行，返回的是其中"今天"那一天', async ({ window, userDataDir }) => {
  const day = todayHere()
  const other = '2026-01-02' // 刻意不是今天

  const got = okToday(
    await addStudy(window, [
      { day: other, ms: 1_800 },
      { day, ms: 200 },
    ]),
  )

  // 回执永远只回答"今天多少"，不是这一批的总和
  expect(got.ms).toBe(200)

  expect(studyRows(userDataDir)).toEqual(
    [
      { day: other, ms: 1_800 },
      { day, ms: 200 },
    ].sort((a, b) => a.day.localeCompare(b.day)),
  )
})

/**
 * IPC 入参不是函数调用，渲染进程递过来什么都有可能。
 * 不挡的话异常会在主进程抛、在渲染侧变成一个没人接的 rejected promise——
 * 界面上表现为"计时器的数字再也不涨了"，而且没有任何线索。
 */
test('study:add 收到非数组 / 坏数据时不抛异常，也不写垃圾进库', async ({
  window,
  userDataDir,
}) => {
  const day = todayHere()
  await addStudy(window, [{ day, ms: 5_000 }])

  const notArray = await window.evaluate(() =>
    (globalThis.window.api.addStudy as unknown as (v: unknown) => Promise<StudyResponse>)('nope'),
  )
  // 库是好的，这一批只是没东西可写 —— 仍然是 ok，不是失败
  expect(okToday(notArray).ms).toBe(5_000)

  const junk = await window.evaluate(() =>
    (
      globalThis.window.api.addStudy as unknown as (v: unknown) => Promise<StudyResponse>
    )([
      { day: '2026-13-45', ms: 1_000 },
      { day: '2026-10-12', ms: -9_000 },
      { day: '2026-10-12', ms: Number.NaN },
      null,
      42,
    ]),
  )
  expect(okToday(junk).ms).toBe(5_000)

  // 库里仍然只有那一行，没有负数、没有 2026-13-45
  expect(studyRows(userDataDir)).toEqual([{ day, ms: 5_000 }])
})

test('study:setGoal 存得住、读得回来，0 = 不设目标', async ({ window }) => {
  expect(okToday(await setGoal(window, 30 * 60_000)).goalMs).toBe(30 * 60_000)
  expect((await studyToday(window)).goalMs).toBe(30 * 60_000)

  expect(okToday(await setGoal(window, 0)).goalMs).toBe(0)
  expect((await studyToday(window)).goalMs).toBe(0)
})

test('study:setGoal 的脏值被钳住，不让它进库', async ({ window, userDataDir }) => {
  const bad = await window.evaluate(() =>
    (globalThis.window.api.setStudyGoal as unknown as (v: unknown) => Promise<StudyResponse>)('abc'),
  )
  expect(okToday(bad).goalMs).toBe(0)

  const tooBig = okToday(await setGoal(window, 999 * 60 * 60 * 1000))
  expect(tooBig.goalMs).toBe(24 * 60 * 60 * 1000)

  const stored = readDb(userDataDir, (db) =>
    db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get(),
  )
  expect(stored).toEqual({ value: String(24 * 60 * 60 * 1000) })
})

/**
 * 目标和累计都在库里，再开一次应用都还在（§5.1：今天累计接着算）。
 *
 * 和别处的重启用例一样**不关第一个实例**（WAL 允许并发读，数据早已提交）。
 * "退出那一刻正在计时的那段补写进去没有"是另一回事，由第 5 步的用例验。
 */
test('再开一次应用：今天累计和目标都还在', async ({ window, userDataDir }) => {
  const day = todayHere()
  await addStudy(window, [{ day, ms: 12_345 }])
  await setGoal(window, 20 * 60_000)

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    expect(await studyToday(w2)).toEqual({ day, ms: 12_345, goalMs: 20 * 60_000 })
  } finally {
    await again.close()
  }
})

// ---------------------------------------------------------------------------
// 界面（§5.3）
// ---------------------------------------------------------------------------

const VIDEO_URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 计时器显示的那串文字（用户真正看见的东西） */
const shown = (page: Page) => page.getByTestId('study-elapsed').innerText()

/** 精确的今天累计（毫秒）。显示那串按秒取整，拿它比毫秒会差最多一秒 */
async function shownMs(page: Page): Promise<number> {
  return Number(await page.getByTestId('study-timer').getAttribute('data-today-ms'))
}

/**
 * 等到**可见的那串数字**真的变了。
 *
 * 刻意盯 innerText 而不是 data-today-ms：§5.5 要求"验证用户真的看得见"。
 * 只断言属性的话，哪天格式化函数崩了、界面显示 NaN，这条照样绿。
 */
async function waitShownChange(page: Page, from: string): Promise<string> {
  await expect
    .poll(() => shown(page), { timeout: 8_000, message: `计时器的数字一直停在 ${from}` })
    .not.toBe(from)
  return shown(page)
}

test('计时器在三个 tab 上都看得见', async ({ window }) => {
  for (const tab of ['play', 'vocab', 'review']) {
    await window.getByTestId(`tab-${tab}`).click()
    // ⚠️ 必须挑可见的那个：播放页切走时是 hidden 但仍在 DOM 里（M2 在这上面踩过）
    await expect(window.locator('[data-testid="study-timer"]:visible')).toBeVisible()
  }
})

test('点开始数字真的在走，点暂停就停住', async ({ window }) => {
  await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')

  await window.getByTestId('study-toggle').click()
  const after = await waitShownChange(window, '0:00')
  // 走的是秒，不是跳到别的什么值
  expect(after).toMatch(/^0:0[1-9]$/)

  // 再等一秒以上，继续在涨
  await waitShownChange(window, after)

  await window.getByTestId('study-toggle').click()
  const paused = await shown(window)
  const pausedMs = await shownMs(window)

  // 暂停之后等两秒，毫秒和显示都一动不动
  await window.waitForTimeout(2_000)
  expect(await shown(window)).toBe(paused)
  expect(await shownMs(window)).toBe(pausedMs)
})

/**
 * §5.1 的正面用例：**计不计时只看开始 / 暂停**。
 *
 * 切到生词本、把视频暂停，计时都照常走。
 * 哪天有人加回"切页就停表"或"只在播放时计时"，这一条当场红。
 */
test('切到生词本、视频暂停时，数字仍在走', async ({ window }) => {
  await window.getByTestId('study-toggle').click()

  // ① 切到生词本：换了页面，表照样走
  await window.getByTestId('tab-vocab').click()
  await expect(window.locator('[data-testid="study-timer"]:visible')).toBeVisible()
  const onVocab = await shown(window)
  await waitShownChange(window, onVocab)

  // ② 回播放页，加载一个视频并暂停它
  await window.getByTestId('tab-play').click()
  await fillUrl(window, VIDEO_URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()

  // v2.2：没有播放键了。「继续」开始播第一句，播到句末它自己停下
  await window.getByTestId('shadow-continue').click()
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
  await playToEndOf(window, 0)
  await expect(window.locator('[data-testid="player-status"][data-status="paused"]')).toBeVisible()

  // 视频停了，学习计时**没停**
  await expect(window.locator('[data-testid="study-timer"][data-running="true"]')).toBeVisible()
  const whilePaused = await shown(window)
  await waitShownChange(window, whilePaused)
})

/**
 * 暂停态要**一眼看得出来**（Xixi 2026-10-12 要求）。
 * 只断言"数字不变"是不够的：一个停住的数字和一个走得慢的数字长得一样。
 */
test('暂停状态一眼看得出来：按钮文字 + 「已暂停」标记 + 数字变灰', async ({ window }) => {
  // 一上来就是暂停态
  await expect(window.getByTestId('study-toggle')).toHaveText('开始学习')
  await expect(window.getByTestId('study-paused')).toBeVisible()

  const elapsed = window.getByTestId('study-elapsed')
  const colorOf = async () => {
    await unhover(window) // BACKLOG #54
    return elapsed.evaluate((el) => getComputedStyle(el).color)
  }

  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-toggle')).toHaveText('暂停')
  // 计时中不该再说"已暂停"
  await expect(window.getByTestId('study-paused')).toHaveCount(0)
  await expect(elapsed).toHaveAttribute('data-dim', 'false')
  const runningColor = await colorOf()

  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-toggle')).toHaveText('开始学习')

  const mark = window.getByTestId('study-paused')
  await expect(mark).toBeVisible()
  // 真的占着地方、真的能看见——样式被谁改没了的话这里会红
  const box = await mark.boundingBox()
  expect(box, '「已暂停」没有占位，等于用户看不见').not.toBeNull()
  expect(box!.width).toBeGreaterThan(0)
  expect(box!.height).toBeGreaterThan(0)

  /**
   * 数字变灰（§5.3：用户的眼睛在数字上）。
   *
   * 比的是**同一个元素在两种状态下**的颜色——这才是"变灰"的意思。
   * 拿旁边某个元素当参照物不行：按钮本身也是 --muted 色，
   * 那样写出来的断言在 data-dim 完全不起作用时也会红（第一版就是这么错的）。
   */
  await expect(elapsed).toHaveAttribute('data-dim', 'true')
  expect(await colorOf(), '暂停和计时中的数字颜色一样，等于没有变灰').not.toBe(runningColor)
})

/** 关掉应用再打开：累计还在，而且**是暂停态**（§5.2：不自动续计） */
test('再开一次应用：今天累计还在，状态是暂停', async ({ window, userDataDir }) => {
  await window.getByTestId('study-toggle').click()
  await waitShownChange(window, '0:00')
  await window.getByTestId('study-toggle').click()

  const stored = studyRows(userDataDir)
  expect(stored).toHaveLength(1)
  expect(stored[0].ms).toBeGreaterThan(0)

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    // 累计读回来了（显示的不是 0:00）
    await expect
      .poll(() => shownMs(w2), { timeout: 8_000 })
      .toBeGreaterThanOrEqual(stored[0].ms)

    // 但表是停着的，不会自己接着走
    await expect(w2.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
    await expect(w2.getByTestId('study-toggle')).toHaveText('开始学习')

    const idle = await shown(w2)
    await w2.waitForTimeout(2_000)
    expect(await shown(w2)).toBe(idle)
  } finally {
    await again.close()
  }
})

/** 跨一小时显示成 h:mm:ss（§5.3 补充）。库里先塞一小时，再开应用 */
test('超过一小时显示成 h:mm:ss，不会出现 65:30', async ({ window, userDataDir }) => {
  // 直接通过通道塞，不等一小时
  await addStudy(window, [{ day: todayHere(), ms: 65 * 60_000 + 30_000 }])

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    await expect(w2.getByTestId('study-elapsed')).toHaveText('1:05:30')
  } finally {
    await again.close()
  }
})

/**
 * 最小窗口宽度下，计时器不和 tab 标签糊在一起（v2-M3，2026-10-13）。
 *
 * 量的是**最宽的那种内容**：跨一小时（`h:mm:ss`，比 `m:ss` 宽两位）
 * 再加上「/ 45 分钟」。平时那串 `0:05` 当然不会相交，所以拿它测
 * 等于什么都没测。
 *
 * `minWidth` 这个数的来历（逐页实测，取最大值）写在
 * electron/main/index.ts 的注释里。
 */
test('最小窗口宽度下，计时器和 tab 标签不相交', async ({ window, app }) => {
  // 先把显示撑到最宽：10:05:30 + 目标
  await setGoal(window, 45 * 60_000)
  await addStudy(window, [{ day: todayHere(), ms: 10 * 60 * 60_000 + 5 * 60_000 + 30_000 }])
  // 计时器只在挂载时 load 一次，所以要重新读一遍页面
  await window.reload()
  await expect(window.getByTestId('study-elapsed')).toHaveText('10:05:30')
  await expect(window.getByTestId('study-goal')).toBeVisible()

  /**
   * 最小宽度**从应用自己那儿问**，不写死在用例里。
   *
   * ⚠️ 写死的版本（第一版）有个毛病：把 minWidth 从 740 下调到 700 时，
   * 红的是"窗口能缩到比 minWidth 更窄"这条——报的原因是错的，
   * 而真正的问题（那个宽度下计时器会压在标签上）压根没被量到。
   * 从应用问的话，不管 minWidth 是多少，下面的几何检查都在**它真正允许的
   * 最窄处**做，所以调小了就会报"压在标签上"。
   */
  const [declared] = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getMinimumSize(),
  )
  expect(declared, 'BrowserWindow 没声明 minWidth，窗口能被拖到任意窄').toBeGreaterThan(0)

  // 按到比它还窄，让 Electron 自己钳回去——钳不住的话上面那个声明只是装饰
  const [width] = await app.evaluate(({ BrowserWindow }, target) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setSize(target, 820)
    return win.getSize()
  }, Math.max(200, declared - 200))
  expect(width, 'minWidth 声明了但没钳住').toBe(declared)

  // 等布局按新宽度落定
  await expect
    .poll(() => window.evaluate(() => globalThis.window.innerWidth), { timeout: 5_000 })
    .toBe(declared)

  const tab = await window.getByTestId('tab-review').boundingBox()
  const timer = await window.getByTestId('study-timer').boundingBox()
  expect(tab).not.toBeNull()
  expect(timer).not.toBeNull()

  /**
   * 要求的不只是"不相交"，而是**至少留 10px**（Xixi 2026-10-13 定）。
   *
   * 1px 余量等于没有余量：字体渲染在别的机器 / 别的系统字号下就能差这么多，
   * 那时这条用例在 CI 上是绿的、用户屏幕上是糊的。
   * minWidth 这个数就是按这条反推出来的（见 electron/main/index.ts 的注释）。
   */
  const MIN_GAP_PX = 10
  const tabRight = tab!.x + tab!.width
  const gap = timer!.x - tabRight
  expect(
    gap,
    `最小宽度 ${declared} 下计时器和「复习」标签只剩 ${Math.round(gap)}px（要求 ≥ ${MIN_GAP_PX}px）`,
  ).toBeGreaterThanOrEqual(MIN_GAP_PX)

  // 顺带：这个宽度下整页也不该出现横向滚动条
  const overflow = await window.evaluate(
    () => document.documentElement.scrollWidth - globalThis.window.innerWidth,
  )
  expect(overflow, '最小宽度下出现了横向滚动').toBeLessThanOrEqual(1)
})

/**
 * 数字变宽**不许推动 tab 标签**。
 *
 * 这条是给 `.study-timer` 那个 `position: absolute` 兜底的：
 * 改成 `margin-left: auto` 之类的流式布局，标签组会跟着计时器的宽度左右漂——
 * 从 `0:05` 跳到 `10:05:30 / 45 分钟` 时整排标签被推一下，
 * 而那时用户的手正要去点某个标签。
 *
 * ⚠️ 上面那条"不相交"抓不住这个：标签被推走了反而更不相交。
 */
test('计时器变宽时 tab 标签不移位', async ({ window }) => {
  await expect(window.getByTestId('study-elapsed')).toHaveText('0:00')
  const before = (await window.getByTestId('tab-review').boundingBox())!

  // 撑到最宽那种内容
  await setGoal(window, 45 * 60_000)
  await addStudy(window, [{ day: todayHere(), ms: 10 * 60 * 60_000 + 5 * 60_000 + 30_000 }])
  await window.reload()
  await expect(window.getByTestId('study-elapsed')).toHaveText('10:05:30')
  await expect(window.getByTestId('study-goal')).toBeVisible()

  const after = (await window.getByTestId('tab-review').boundingBox())!
  expect(
    Math.abs(after.x - before.x),
    `计时器从 0:00 变成 10:05:30 之后，「复习」标签挪了 ${Math.round(after.x - before.x)}px`,
  ).toBeLessThanOrEqual(1)
})

// ---------------------------------------------------------------------------
// 今日目标弹层 + 到点提醒（§5.1 / §5.3）
// ---------------------------------------------------------------------------

test('目标弹层：选一档存得住，点外面和 Esc 都能关', async ({ window }) => {
  const pop = window.getByTestId('study-goal-pop')
  await expect(pop).toHaveCount(0)

  // ① 打开 → 选 30 分钟 → 弹层自己关掉，计时器上出现「/ 30 分钟」
  await window.getByTestId('study-goal-open').click()
  await expect(pop).toBeVisible()
  await window.getByTestId('study-goal-30').click()
  await expect(pop).toHaveCount(0)
  await expect(window.getByTestId('study-goal')).toHaveText('/ 30 分钟')

  // ② 再打开，当前那一档是选中态（不然用户不知道现在设的是多少）
  await window.getByTestId('study-goal-open').click()
  await expect(window.getByTestId('study-goal-30')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('study-goal-20')).toHaveAttribute('data-on', 'false')

  // ③ 点外面关闭
  await window.getByTestId('tabs').click({ position: { x: 5, y: 5 } })
  await expect(pop).toHaveCount(0)

  // ④ Esc 关闭
  await window.getByTestId('study-goal-open').click()
  await expect(pop).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)

  // ⑤ 「不设目标」把那一行去掉
  await window.getByTestId('study-goal-open').click()
  await window.getByTestId('study-goal-none').click()
  await expect(window.getByTestId('study-goal')).toHaveCount(0)
})

test('目标重启之后还在，弹层里的档位也回显', async ({ window, userDataDir }) => {
  await window.getByTestId('study-goal-open').click()
  await window.getByTestId('study-goal-45').click()
  await expect(window.getByTestId('study-goal')).toHaveText('/ 45 分钟')

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    await expect(w2.getByTestId('study-goal')).toHaveText('/ 45 分钟')
    await w2.getByTestId('study-goal-open').click()
    await expect(w2.getByTestId('study-goal-45')).toHaveAttribute('data-on', 'true')
  } finally {
    await again.close()
  }
})

/**
 * 到点提醒（§5.1）。
 *
 * **不加测试时钟开关**：通道收的是毫秒、界面只给分钟档，
 * 所以这里直接把目标设成 2 秒，放着真的走 2 秒就到点了。
 * 加一条"加速时钟"的测试缝要新开一个 SHADOW_* env 走
 * main → additionalArguments → preload，而且 production 构建下会被摇掉。
 */
test('到点出现提示条，播放没停、计时没停，不会出现第二条', async ({ window }) => {
  /*
    顺序要紧：先设目标、reload 让计时器读到它，**再**加载视频。
    反过来的话 reload 会把已加载的视频冲掉（字幕和播放器都只在内存里），
    于是 player-status 等不到 ready——第一版就是这么写错的。
  */
  await setGoal(window, 2_000)
  await window.reload()

  await fillUrl(window, VIDEO_URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()
  await window.getByTestId('shadow-continue').click()
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()

  const banner = window.getByTestId('study-reminder')
  await expect(banner).toHaveCount(0)

  await window.getByTestId('study-toggle').click()
  await expect(banner).toBeVisible({ timeout: 10_000 })

  // 真的占着地方、用户真看得见
  const box = await banner.boundingBox()
  expect(box, '提示条没有占位，等于用户看不见').not.toBeNull()
  expect(box!.width).toBeGreaterThan(0)
  expect(box!.height).toBeGreaterThan(0)

  // §5.1：只提醒——播放**没停**、计时**没停**
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
  await expect(window.locator('[data-testid="study-timer"][data-running="true"]')).toBeVisible()
  const atRemind = await shown(window)
  await waitShownChange(window, atRemind)

  // 再等 3 秒也不会冒出第二条（每天最多一次）
  await window.waitForTimeout(3_000)
  await expect(banner).toHaveCount(1)

  // 点掉之后不再出现
  await window.getByTestId('study-reminder-close').click()
  await expect(banner).toHaveCount(0)
  await window.waitForTimeout(3_000)
  await expect(banner).toHaveCount(0)
})

/**
 * 提示条**不压字幕**（§5.1）。它横在 tab 栏下面、正文上面，
 * 所以和字幕面板的盒子不该相交——做成浮层就会压住正在练的那一句。
 */
test('提示条不遮挡字幕', async ({ window }) => {
  // 同上：先设目标 + reload，再加载视频
  await setGoal(window, 1_000)
  await window.reload()

  await fillUrl(window, VIDEO_URL)
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  await window.getByTestId('study-toggle').click()
  const banner = window.getByTestId('study-reminder')
  await expect(banner).toBeVisible({ timeout: 10_000 })

  const b = (await banner.boundingBox())!
  const t = (await window.getByTestId('transcript').boundingBox())!
  expect(
    b.y + b.height,
    `提示条压在字幕上了（提示条到 ${Math.round(b.y + b.height)}，字幕从 ${Math.round(t.y)} 开始）`,
  ).toBeLessThanOrEqual(t.y + 1)
})

/** 重启之后今天已达标：**不补发**提醒（§5.4） */
test('重启后今天已达标，不再弹提醒', async ({ window, userDataDir }) => {
  await setGoal(window, 60_000)
  await addStudy(window, [{ day: todayHere(), ms: 90_000 }])

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')
    await expect(w2.getByTestId('study-elapsed')).toHaveText('1:30')

    // 开始学也不会弹——今天这一条已经算发过了
    await w2.getByTestId('study-toggle').click()
    await w2.waitForTimeout(2_500)
    await expect(w2.getByTestId('study-reminder')).toHaveCount(0)
  } finally {
    await again.close()
  }
})

/**
 * 「已学 … / 目标」那一整段本身就是打开弹层的入口（2026-10-13 改，
 * 原来是一个独立的「目标」按钮——它让 minWidth 要从 740 提到 825）。
 */
test('点数字那一段能打开弹层，键盘也能（Tab 聚焦后 Enter）', async ({ window }) => {
  const pop = window.getByTestId('study-goal-pop')

  // ① 鼠标：点在数字上
  await window.getByTestId('study-elapsed').click()
  await expect(pop).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)

  // ② 鼠标：点在「设目标」那几个字上
  await window.getByTestId('study-goal-cta').click()
  await expect(pop).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)

  /**
   * ③ 键盘：聚焦之后按 Enter。
   *
   * 这条钉住"它是个真 `<button>`"——换成加了 onClick 的 `<span>` 的话，
   * 既 Tab 不到也响应不了 Enter，而这是设目标的唯一入口。
   */
  await window.getByTestId('study-goal-open').focus()
  await expect(window.getByTestId('study-goal-open')).toBeFocused()
  await window.keyboard.press('Enter')
  await expect(pop).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)

  // ④ 空格也该行（按钮的默认行为）
  await window.getByTestId('study-goal-open').focus()
  await window.keyboard.press(' ')
  await expect(pop).toBeVisible()
})

test('没设目标时「设目标」可见、用强调色、而且能点', async ({ window }) => {
  const cta = window.getByTestId('study-goal-cta')
  await expect(cta).toBeVisible()
  await expect(window.getByTestId('study-goal')).toHaveCount(0)

  // 真的占着地方
  const box = await cta.boundingBox()
  expect(box, '「设目标」没有占位，等于用户看不见').not.toBeNull()
  expect(box!.width).toBeGreaterThan(0)

  /**
   * 强调色：和旁边那串数字**颜色不一样**（Xixi 2026-10-13 要求）。
   * 比的是同一行里的两个元素——写死一个 rgb 值的话，
   * 哪天主题色改了这条会红，而那不是 bug。
   */
  await unhover(window) // BACKLOG #54
  const ctaColor = await cta.evaluate((el) => getComputedStyle(el).color)
  const numColor = await window
    .getByTestId('study-elapsed')
    .evaluate((el) => getComputedStyle(el).color)
  expect(ctaColor, '「设目标」和数字同色，看不出是强调').not.toBe(numColor)

  // 能点：点完设一档，那一段就换成「/ 20 分钟」
  await cta.click()
  await window.getByTestId('study-goal-20').click()
  await expect(window.getByTestId('study-goal')).toHaveText('/ 20 分钟')
  await expect(cta).toHaveCount(0)
})

/**
 * 悬停提示用的是视频库那套 300ms 自定义提示，**不是原生 title**
 * （原生的延迟 1~2 秒且网页改不了，还会和自定义提示叠出两层）。
 */
test('悬停 300ms 出现「点击设置今日目标」，不是原生 title', async ({ window }) => {
  const trigger = window.getByTestId('study-goal-open')
  const tip = window.getByTestId('study-tip')

  // 刻意没有 title 属性——有的话两层提示会一起冒出来
  expect(await trigger.getAttribute('title')).toBeNull()

  await expect(tip).toHaveCount(0)
  await trigger.hover()
  await expect(tip).toBeVisible()
  await expect(tip).toHaveText('点击设置今日目标')

  // 移开就收
  await window.getByTestId('tab-play').hover()
  await expect(tip).toHaveCount(0)

  // 键盘聚焦也给（和鼠标一致）
  await trigger.focus()
  await expect(tip).toBeVisible()
  await trigger.blur()
  await expect(tip).toHaveCount(0)
})

/** 手形光标：这一段看起来像文字，不给光标提示的话没人会去点 */
test('数字那一段的光标是手形，悬停时背景高亮', async ({ window }) => {
  const trigger = window.getByTestId('study-goal-open')
  expect(await trigger.evaluate((el) => getComputedStyle(el).cursor)).toBe('pointer')

  /*
    ⚠️ 基线必须在**没有悬停**的状态下读（BACKLOG #54）。不清 hover 的话，
    物理光标正好压在这一段时 before 本身就是悬停色，两次读到同一个值，
    下面那条"不相等"的断言恒假——一条看起来在验悬停、实际什么都没验的用例。
  */
  await unhover(window)
  const before = await trigger.evaluate((el) => getComputedStyle(el).backgroundColor)
  await trigger.hover()
  const after = await trigger.evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(after, '悬停时背景没有变化，看不出可以点').not.toBe(before)
})

// ---------------------------------------------------------------------------
// §5.2 的兜底：真实主进程的 powerMonitor 与退出流程
// ---------------------------------------------------------------------------

/**
 * 这一组验的是**单测验不到的那一层**：`powerMonitor` 的事件到底有没有接上、
 * preload 到底有没有把那条推送通道暴露出去、以及**退出时那一段真的落库了没有**
 * （关库和写库的先后顺序只有真实主进程里才看得出来）。
 * 累加语义本身由 tests/unit/study-store.test.ts 覆盖。
 */

/**
 * 用**真实 Cmd+Q 的那条路**退出，并等进程真的死掉。
 *
 * ⚠️ 不用 `app.close()`：Playwright 那个方法走的是自己的一套收尾，
 * **而 Cmd+Q 走的是菜单 role 'quit' → `app.quit()` → `before-quit`**。
 * 我们在 before-quit 上挂了拦截，所以必须验的是后者那条路
 * ——而且要断言**进程真的退出了**，不是"close() 返回了"。
 * 2026-10-14 之前这里只有 `app.close()`，那是一处假绿：
 * 退出被取消（应用关不掉）时它照样绿。
 */
async function quitAndWaitExit(app: ElectronApplication, timeoutMs = 10_000): Promise<void> {
  const proc = app.process()
  const exited = new Promise<void>((resolve) => {
    if (proc.exitCode !== null) resolve()
    proc.once('exit', () => resolve())
  })

  await app.evaluate(({ app: a }) => {
    a.quit()
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  const result = await Promise.race([exited.then(() => 'exited' as const), timedOut])
  clearTimeout(timer)

  expect(
    result,
    `app.quit() 之后 ${timeoutMs}ms 进程还活着——退出被取消了（应用关不掉）`,
  ).toBe('exited')
}

/** 让主进程发一条 powerMonitor 事件。它是个 EventEmitter，emit 得动 */
async function emitPower(
  app: ElectronApplication,
  event: 'suspend' | 'resume',
): Promise<void> {
  await app.evaluate(({ powerMonitor }, e) => {
    ;(powerMonitor as unknown as { emit(name: string): void }).emit(e)
  }, event)
}

test('preload 暴露了生命周期那两个方法', async ({ window }) => {
  const types = await window.evaluate(() => ({
    on: typeof globalThis.window.api.onStudyLifecycle,
    ack: typeof globalThis.window.api.studyFlushed,
  }))
  expect(types).toEqual({ on: 'function', ack: 'function' })
})

test('睡眠：suspend 停表并补写，唤醒后转为暂停', async ({ window, app, userDataDir }) => {
  await window.getByTestId('study-toggle').click()
  await waitShownChange(window, '0:00')
  await expect(window.locator('[data-testid="study-timer"][data-running="true"]')).toBeVisible()

  await emitPower(app, 'suspend')

  // 停表了，而且那一段真的落库了（不是只停在内存里）
  await expect(window.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  await expect(window.getByTestId('study-paused')).toBeVisible()
  await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
  expect(studyRows(userDataDir)[0].ms).toBeGreaterThan(0)

  // §5.2：唤醒之后**仍然是暂停**，不自动续计
  await emitPower(app, 'resume')
  await expect(window.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  await expect(window.getByTestId('study-toggle')).toHaveText('开始学习')

  // 等两秒确认它真没自己走起来
  const idle = await shown(window)
  await window.waitForTimeout(2_000)
  expect(await shown(window)).toBe(idle)
})

/**
 * 漏掉 suspend 也不能出事：单调时钟在睡眠期间不前进，增量还在 pending 里，
 * `resume` 这一边停表 + 补写。正确性押在 resume 上。
 */
test('只收到 resume（没有 suspend）：照样停表 + 补写', async ({ window, app, userDataDir }) => {
  await window.getByTestId('study-toggle').click()
  await waitShownChange(window, '0:00')

  await emitPower(app, 'resume')

  await expect(window.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
  expect(studyRows(userDataDir)[0].ms).toBeGreaterThan(0)
})

/**
 * ⚠️ **退出时正在计时的那一段必须落库。**
 *
 * 这条是第 5 步的核心，而且**只有真实主进程里才验得到**：
 * `before-quit` 本来就有一行 `db?.close()`，不拦一次就去等渲染层的话，
 * 库已经关了、增量到达时没有连接可写，而且一声不响。
 */
test('退出时正在计时：最后那一段写进了库', async ({ window, app, userDataDir }) => {
  await window.getByTestId('study-toggle').click()

  // 攒够一眼能认出来的量，但别超过 30 秒（否则会走正常的节流写库，验不到退出那条路）
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(2_000)
  const before = await shownMs(window)

  // 这一刻库里还什么都没有——不先确认这一点的话，下面那条断言会在
  // 一个本来就被节流写过的值上假绿
  expect(studyRows(userDataDir)).toEqual([])

  await quitAndWaitExit(app)

  const after = studyRows(userDataDir)
  expect(after, '退出时正在计时的那一段没写进库').toHaveLength(1)
  expect(after[0].day).toBe(todayHere())
  expect(after[0].ms).toBeGreaterThanOrEqual(2_000)
  // 不该多记：退出那一刻之后不会再涨
  expect(after[0].ms).toBeLessThanOrEqual(before + 2_000)
})

/** 退出时是暂停态：暂停那一下已经写过了，退出不该再多写一行或多加一笔 */
test('退出时已是暂停态：库里的数不变', async ({ window, app, userDataDir }) => {
  await window.getByTestId('study-toggle').click()
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(1_000)
  await window.getByTestId('study-toggle').click()

  await expect.poll(() => studyRows(userDataDir).length, { timeout: 5_000 }).toBe(1)
  const paused = studyRows(userDataDir)[0].ms

  await quitAndWaitExit(app)

  const after = studyRows(userDataDir)
  expect(after).toHaveLength(1)
  expect(after[0].ms).toBe(paused)
})

/** 退出之后再打开：累计接着算，而且状态是暂停（§5.2） */
test('退出再打开：那一段还在，状态是暂停', async ({ window, app, userDataDir }) => {
  await window.getByTestId('study-toggle').click()
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(2_000)

  await quitAndWaitExit(app)
  const written = studyRows(userDataDir)[0].ms

  const again = await relaunch(userDataDir)
  try {
    const w2 = await again.firstWindow()
    await w2.waitForLoadState('domcontentloaded')

    await expect.poll(() => shownMs(w2), { timeout: 8_000 }).toBe(written)
    await expect(w2.locator('[data-testid="study-timer"][data-running="false"]')).toBeVisible()
  } finally {
    await again.close()
  }
})

/**
 * ⚠️ **关窗口那条路单独验。**
 *
 * macOS 上关窗口**不等于退应用**（`window-all-closed` 在 darwin 下不 quit），
 * 所以 `before-quit` 压根不会触发——但渲染进程会被销毁。
 * 不在窗口的 `close` 上补一次写库的话，"点右上角红叉"会丢掉最后那一段，
 * 而 `app.close()` 走的是退出那条路、验不到这里。
 */
test('关窗口（不退应用）：最后那一段也写进了库', async ({ window, app, userDataDir }) => {
  await window.getByTestId('study-toggle').click()
  await expect.poll(() => shownMs(window), { timeout: 10_000 }).toBeGreaterThan(2_000)

  // 这一刻还没被节流写过
  expect(studyRows(userDataDir)).toEqual([])

  // 走真实的窗口关闭（不是 app.quit）
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].close()
  })

  await expect
    .poll(() => studyRows(userDataDir).length, { timeout: 5_000, message: '关窗口之后库里还是空的' })
    .toBe(1)
  expect(studyRows(userDataDir)[0].ms).toBeGreaterThanOrEqual(2_000)
})

// ---------------------------------------------------------------------------
// v2-M5：三段式计时器的留档截图（§7.1 第 3 条，交接包 2）
// ---------------------------------------------------------------------------

/**
 * 四个状态各留一张。断言只验到"图真的生成了"——长得对不对是人看的
 * （对着 design_handoff_main_screen/screenshots 的 01 / 04 核）。
 *
 * 几何和颜色那几条真断言在下面那组「三段」里，不在这儿。
 */
test.describe('计时器留档截图', () => {
  const wide = async (app: ElectronApplication) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1440, 880)
    })
  }

  test('未设目标且暂停 / 浮层打开', async ({ window, app }) => {
    await wide(app)
    await expect(window.getByTestId('study-goal-cta')).toBeVisible()
    await expect(window.getByTestId('study-paused')).toBeVisible()
    await shoot(window, 'timer-1-no-goal-paused')

    await window.getByTestId('study-goal-open').click()
    await expect(window.getByTestId('study-goal-pop')).toBeVisible()
    await shoot(window, 'timer-2-goal-popover')
  })

  test('设了目标且计时中', async ({ window, app }) => {
    await wide(app)
    await setGoal(window, 30 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 18 * 60_000 + 42_000 }])
    await window.reload()
    await window.getByTestId('study-toggle').click()
    await expect(window.getByTestId('study-state')).toBeVisible()
    await expect(window.getByTestId('study-ring')).toHaveAttribute('data-reached', 'false')
    await shoot(window, 'timer-3-goal-running')
  })

  test('已达成目标：绿环 + ✓ + 「已达成」', async ({ window, app }) => {
    await wide(app)
    await setGoal(window, 30 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 30 * 60_000 + 2_000 }])
    await window.reload()
    await window.getByTestId('study-toggle').click()
    await expect(window.getByTestId('study-ring')).toHaveAttribute('data-reached', 'true')
    await expect(window.getByTestId('study-goal')).toContainText('已达成')
    await shoot(window, 'timer-4-goal-reached')
  })
})

/**
 * 三段式计时器里**只看得见、看不出属性**的那几件事（v2-M5 §7.1 第 3 条）。
 *
 * 这一组全部去量计算样式和 SVG 的实际参数。只断言 data-* 的话，
 * 属性全对而环画不出来、按钮不是实色、达成了也不变绿——测试照样绿，
 * 而用户看到的是一个没反应的控件。
 */
test.describe('三段式计时器的外观', () => {
  test('没设目标时不画进度环，设了才画', async ({ window }) => {
    await expect(window.getByTestId('study-ring')).toHaveCount(0)
    await expect(window.getByTestId('study-goal-cta')).toHaveText('设目标')

    await setGoal(window, 30 * 60_000)
    await window.reload()
    await expect(window.getByTestId('study-ring')).toBeVisible()
    await expect(window.getByTestId('study-goal-cta')).toHaveCount(0)
  })

  /**
   * ⚠️ 环要**真的跟着进度走**。
   *
   * 这一条验的是 stroke-dashoffset：进度越大、offset 越小。
   * 只看"环在不在"的话，一个永远画满（或永远空）的环也能过——
   * 而那正是写错 dasharray / dashoffset 时最常见的样子。
   */
  test('进度环的长度真的跟着今天学了多久变', async ({ window }) => {
    const offset = () =>
      window
        .getByTestId('study-ring')
        .locator('.study-ring-fill')
        .evaluate((el) => Number(getComputedStyle(el).strokeDashoffset.replace('px', '')))

    await setGoal(window, 60 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 6 * 60_000 }])
    await window.reload()
    const tenth = await offset()

    await addStudy(window, [{ day: todayHere(), ms: 24 * 60_000 }])
    await window.reload()
    await expect(window.getByTestId('study-elapsed')).toHaveText('30:00')
    const half = await offset()

    // 走了一半时剩下的那段弧，必须明显短于只走了十分之一时
    expect(half, '进度涨了，环却没跟着长').toBeLessThan(tenth)
    expect(tenth, '一成的进度把环画满了').toBeGreaterThan(0)
  })

  test('达成目标：环变绿、中间出现 ✓', async ({ window }) => {
    await setGoal(window, 20 * 60_000)
    await addStudy(window, [{ day: todayHere(), ms: 25 * 60_000 }])
    await window.reload()

    const ring = window.getByTestId('study-ring')
    await expect(ring).toHaveAttribute('data-reached', 'true')
    await unhover(window) // BACKLOG #54
    expect(
      await ring.locator('.study-ring-fill').evaluate((el) => getComputedStyle(el).stroke),
      '达成了但环还是蓝的',
    ).toBe('rgb(47, 143, 78)')
    await expect(ring.locator('.study-ring-check'), '达成了但环里没有 ✓').toBeVisible()
  })

  /**
   * ⚠️ **v2.2 起「开始学习」不再是实色主按钮**（原要求见交接包 2-3）。
   *
   * 原来的理由是"暂停时整条顶栏里最该点的就是它"。但刚启动时它是**整个窗口**里
   * 唯一的实色按钮，而它只启动计时：第一次用的人会以为"从这里开始"，点了之后
   * 什么都没发生——真正的第一步是下面的链接输入框。
   *
   * 所以它降成次要按钮，但仍然要和计时中的「暂停」分得开：暂停时**加粗、墨色描边**，
   * 计时中是常规字重、灰色描边。这条盯的就是"分得开"和"不是实色底"两件事。
   */
  test('暂停时「开始学习」加粗但不是实色底，计时中「暂停」是常规字重', async ({ window }) => {
    const look = async () => {
      // BACKLOG #54：这条就是被真实光标咬过的那一条（2026-10-22 读到 --primary-hover）
      await unhover(window)
      return window.getByTestId('study-toggle').evaluate((el) => {
        const s = getComputedStyle(el)
        return { bg: s.backgroundColor, weight: s.fontWeight, border: s.borderTopColor }
      })
    }

    await expect(window.getByTestId('study-toggle')).toHaveText('开始学习')
    expect(await look(), '暂停时「开始学习」的长相不对').toEqual({
      bg: 'rgb(255, 255, 255)',
      weight: '700',
      border: 'rgb(18, 18, 18)', // --text #121212
    })

    await window.getByTestId('study-toggle').click()
    await expect(window.getByTestId('study-toggle')).toHaveText('暂停')
    const running = await look()
    expect(running.weight, '计时中「暂停」还加着粗，抢了注意力').not.toBe('700')
    expect(running.bg, '计时中「暂停」成了实色底').toBe('rgb(255, 255, 255)')
  })

  test('暂停时数字变灰，计时中变回正文色', async ({ window }) => {
    const color = async () => {
      await unhover(window) // BACKLOG #54
      return window.getByTestId('study-elapsed').evaluate((el) => getComputedStyle(el).color)
    }

    const paused = await color()
    await window.getByTestId('study-toggle').click()
    await expect(window.getByTestId('study-state')).toBeVisible()
    expect(await color(), '开表之后数字还是灰的').not.toBe(paused)
  })
})
