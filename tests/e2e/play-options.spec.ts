import { resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import {
  CAPTIONS_FIXTURE,
  expect,
  installFakeMic,
  loadVideo,
  playToEndOf,
  positionMs,
  readDb,
  replaySentence,
  seekTo,
  SPEAKER_CHANGE_FIXTURE,
  test,
} from './fixtures'

/**
 * 播放选项（设计稿 Shadow，跟读控制正下方那一行）：单句循环、每句播完停下、速度。
 *
 * 两个开关是正交的，四种组合的判断在 shared/play-options.ts（单元测试逐格验过）。
 * 这里盯的是**接到真实播放器上之后**的那几件事：
 *
 * | 要验的 | 坏掉时用户看到的 | 怎么验 |
 * |---|---|---|
 * | 循环 + 停下：空格重播这一句，→ 才去下一句 | 开了循环，一按空格还是走了 | 句子编号不变、位置回到句首 |
 * | 停下关着：句末不停，一句一句往下走 | 关了还是停 / 高亮卡在第一句 | 编号在涨、一直在播 |
 * | 只循环：句末自己回到句首 | 播过去了，或者卡在句末反复跳 | 编号不变、位置回到句首，连着两圈 |
 * | 速度真的设到了播放器上 | 分段选择变了，听起来没变 | 假播放器自己报的倍速 + 量时间走得多快 |
 * | 三项都记得住 | 每次打开都要重新设 | 同一个数据目录再起一次应用 |
 */

const ROOT = resolve(import.meta.dirname, '../..')
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

const bar = (w: Page) => w.getByTestId('shadow-bar')
const options = (w: Page) => w.getByTestId('play-options')
const player = (w: Page) => w.getByTestId('fake-player')
const playing = (w: Page) => w.locator('[data-testid="player-status"][data-status="playing"]')

async function open(w: Page) {
  await loadVideo(w, URL)
  await w.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

async function bounds(w: Page, index: number) {
  const s = w.getByTestId('sentence').nth(index)
  return {
    start: Number(await s.getAttribute('data-start-ms')),
    end: Number(await s.getAttribute('data-end-ms')),
  }
}

/** 库里存的播放选项（没存过的键不在里面） */
const saved = (userDataDir: string): Record<string, string> =>
  readDb(userDataDir, (db) =>
    Object.fromEntries(
      (
        db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.play.%'").all() as Array<{
          key: string
          value: string
        }>
      ).map((r) => [r.key.replace('shadow.play.', ''), r.value]),
    ),
  )

/** 模拟用户在 YouTube 原生齿轮里改了速度（假播放器的测试缝） */
async function nativeRate(w: Page, rate: number) {
  await player(w).evaluate((el, r) => el.dispatchEvent(new CustomEvent('fake-rate', { detail: r })), rate)
}

/**
 * 播放位置相对真实时间走得多快。
 * 在页面里盯着 `data-current-ms` 的每次变化记时刻，首尾两次一除——
 * 从外面隔着进程读两次的话，200ms 的轮询间隔全算进误差里。
 */
async function measuredSpeed(w: Page, spanMs = 1600): Promise<number> {
  return w.getByTestId('shadow-bar').evaluate(
    (el, span) =>
      new Promise<number>((done) => {
        let first: { at: number; ms: number } | null = null
        const seen = new MutationObserver(() => {
          const now = { at: performance.now(), ms: Number(el.getAttribute('data-current-ms')) }
          if (!first) first = now
          else if (now.at - first.at >= span) {
            seen.disconnect()
            done((now.ms - first.ms) / (now.at - first.at))
          }
        })
        seen.observe(el, { attributes: true, attributeFilter: ['data-current-ms'] })
      }),
    spanMs,
  )
}

/** 用同一个数据目录再开一次应用（验"关掉再打开还记得"） */
async function relaunch(userDataDir: string): Promise<ElectronApplication> {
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
      SHADOW_ONBOARDED: '1',
      SHADOW_SPLASH: '0',
      SHADOW_TIPS: '0',
      NODE_ENV: 'test',
    },
  })
}

test.describe('默认状态和长相', () => {
  test('跟读控制正下方一行三项：循环关、停下开、速度 1×；原来那段说明没有了', async ({
    window,
    userDataDir,
  }) => {
    await open(window)

    await expect(options(window)).toBeVisible()
    await expect(options(window)).toHaveAttribute('aria-label', '播放选项')
    await expect(window.getByTestId('shadow-note')).toHaveCount(0)
    await expect(window.getByTestId('play-page')).not.toContainText('录音只存在这台电脑上')

    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'false')
    await expect(window.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'true')
    await expect(window.getByTestId('opt-rate').getByRole('button')).toHaveText(['0.75×', '1×', '1.25×'])
    await expect(window.getByTestId('opt-rate-1')).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByTestId('opt-rate-0.75')).toHaveAttribute('aria-pressed', 'false')
    await expect(window.getByTestId('opt-rate-1.25')).toHaveAttribute('aria-pressed', 'false')
    await expect(player(window)).toHaveAttribute('data-rate', '1')

    // 读屏念得出每个控件叫什么：开关的名字来自旁边那个 label
    await expect(options(window).getByRole('switch', { name: '单句循环' })).toBeVisible()
    await expect(options(window).getByRole('switch', { name: '每句播完停下' })).toBeVisible()
    await expect(options(window).getByRole('group', { name: '播放速度' })).toBeVisible()

    // 在跟读控制下面，一条 1px 细线隔开，左边和它对齐
    const shadow = (await bar(window).boundingBox())!
    const row = (await options(window).boundingBox())!
    expect(row.y).toBeGreaterThanOrEqual(shadow.y + shadow.height)
    expect(Math.round(row.x)).toBe(Math.round(shadow.x))
    const line = await options(window).evaluate((el) => {
      const cs = getComputedStyle(el)
      return `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`
    })
    expect(line).toBe('1px solid rgb(223, 223, 223)')

    // 小号开关 36×20，分段选择每项高 26，三项在同一行上
    const sw = (await window.getByTestId('opt-loop').boundingBox())!
    expect([Math.round(sw.width), Math.round(sw.height)]).toEqual([36, 20])
    const seg = (await window.getByTestId('opt-rate-1').boundingBox())!
    expect(Math.round(seg.height)).toBe(26)
    const mids = await options(window)
      .locator('.ep-play-option')
      .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)))
    expect(mids).toHaveLength(3)
    expect(Math.max(...mids) - Math.min(...mids)).toBeLessThanOrEqual(1)

    // 还没碰过：库里一个键都没写
    expect(saved(userDataDir)).toEqual({})
  })

  test('点开关旁边的文字也能拨；拨了就落库', async ({ window, userDataDir }) => {
    await open(window)

    await options(window).getByText('单句循环').click()
    await expect(window.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'true')
    // 圆点真的滑到右边去了（有 0.15 秒的过渡，等它到位）
    await expect
      .poll(() =>
        window.getByTestId('opt-loop').evaluate((el) =>
          Math.round(el.querySelector('.slide-switch-knob')!.getBoundingClientRect().left - el.getBoundingClientRect().left),
        ),
      )
      .toBe(19)

    await options(window).getByText('每句播完停下').click()
    await expect(window.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'false')

    await expect.poll(() => saved(userDataDir)).toMatchObject({ loop: '1', pauseAtEnd: '0' })
  })
})

test.describe('单句循环 + 每句播完停下', () => {
  test('句末照常停下；空格把这一句再播一遍，→ 才去下一句', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-loop').click()

    const first = await playToEndOf(window, 0)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '想录下来和原声对比，按回车开始录音。不录也可以，读完按空格再听一遍，按 → 去下一句。',
    )
    // 停在句末、轮到用户：「继续」仍然是该按的键
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'true')

    // 空格：还是第 1 句，从句首播
    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(playing(window)).toBeVisible()
    expect(await positionMs(window)).toBeLessThan(first.end - 600)
    await expect(window.getByTestId('shadow-sub')).toHaveText('播完会停下等你')

    // 播完又停在第 1 句
    await seekTo(window, first.end - 500)
    await expect(bar(window)).toHaveAttribute('data-paused', 'true', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-index', '0')

    // →：去第 2 句，到了那边循环的是第 2 句
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    const second = await bounds(window, 1)
    await seekTo(window, second.end - 500)
    await expect(bar(window)).toHaveAttribute('data-paused', 'true', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-index', '1')

    await window.getByTestId('shadow-continue').click()
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect.poll(() => positionMs(window)).toBeLessThan(second.end - 600)
    expect(await positionMs(window)).toBeGreaterThanOrEqual(second.start)
  })
})

test.describe('每句播完停下关着：连续播放', () => {
  test('句末不停，句子一句一句往下走，「继续」不是主要按钮', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-pause').click()

    // 还没开始：提示不再说"播完会自动停下"
    await expect(window.getByTestId('shadow-hint')).toHaveText('按空格开始。会连续播下去，不会停。')

    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-sub')).toHaveText('连续播放中')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '连续播放，不会停。想跟读，打开下面的「每句播完停下」。',
    )
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'false')

    const first = await bounds(window, 0)
    await seekTo(window, first.end - 400)
    await expect(bar(window)).toHaveAttribute('data-index', '1', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(playing(window)).toBeVisible()
    // 字幕的高亮跟着走
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-active-index', '1')

    const second = await bounds(window, 1)
    await seekTo(window, second.end - 400)
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 8000 })
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(playing(window)).toBeVisible()
  })

  test('用户自己点了视频上的暂停，「继续」接着播，不跳句', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-pause').click()
    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()

    await player(window).evaluate((el) => el.dispatchEvent(new CustomEvent('fake-pause')))
    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    const at = await positionMs(window)

    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    expect(await positionMs(window)).toBeGreaterThanOrEqual(at)
  })

  test('最后一句播过去就是"已读到末尾"', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-pause').click()

    const count = await window.getByTestId('sentence').count()
    const last = await bounds(window, count - 1)
    await replaySentence(window, count - 1)
    await seekTo(window, last.end - 400)

    await expect(bar(window)).toHaveAttribute('data-phase', 'ended', { timeout: 8000 })
    await expect(window.getByTestId('shadow-state')).toHaveText('已读到末尾')
  })
})

test.describe('单句循环开、每句播完停下关', () => {
  test('这一句播完立刻从句首重播，一圈接一圈；→ 去下一句，关掉循环就往下走', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-loop').click()
    await window.getByTestId('opt-pause').click()

    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-sub')).toHaveText('单句循环中')
    await expect(window.getByTestId('shadow-hint')).toHaveText('这一句会一直重复。按 → 去下一句。')
    await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'false')

    const first = await bounds(window, 0)
    // 连着两圈：快进到句尾，位置自己回到句首附近，句子编号不变，一直没停
    for (let lap = 0; lap < 2; lap += 1) {
      await seekTo(window, first.end - 400)
      await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(first.end - 400)
      await expect
        .poll(() => positionMs(window), { timeout: 8000, intervals: [100] })
        .toBeLessThan(first.start + 1500)
      await expect(bar(window)).toHaveAttribute('data-index', '0')
      await expect(bar(window)).toHaveAttribute('data-paused', 'false')
      await expect(playing(window)).toBeVisible()
    }

    // →：换到第 2 句，循环的是第 2 句
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    const second = await bounds(window, 1)
    await seekTo(window, second.end - 400)
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(second.end - 400)
    await expect
      .poll(() => positionMs(window), { timeout: 8000, intervals: [100] })
      .toBeLessThan(second.start + 1500)
    await expect(bar(window)).toHaveAttribute('data-index', '1')

    // 关掉循环：这一句播完就去第 3 句
    await window.getByTestId('opt-loop').click()
    await expect(window.getByTestId('shadow-sub')).toHaveText('连续播放中')
    await seekTo(window, second.end - 400)
    await expect(bar(window)).toHaveAttribute('data-index', '2', { timeout: 8000 })
    await expect(playing(window)).toBeVisible()
  })

  test('最后一句也一样循环，不会掉进"已读到末尾"', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-loop').click()
    await window.getByTestId('opt-pause').click()

    const count = await window.getByTestId('sentence').count()
    const last = await bounds(window, count - 1)
    await replaySentence(window, count - 1)
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
    // 最后一句没有下一句，提示里不提 →
    await expect(window.getByTestId('shadow-hint')).toHaveText('这一句会一直重复。')

    await seekTo(window, last.end - 400)
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(last.end - 400)
    await expect
      .poll(() => positionMs(window), { timeout: 8000, intervals: [100] })
      // 阈值要**严格在快进落点之前**：最后一句不到两秒，用 start + 1500 的话
      // 快进落点本身就满足，循环坏了这条也过
      .toBeLessThan(last.end - 600)
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
  })
})

test.describe('很短的一句也循环得住', () => {
  test.use({ fixtureCaptions: SPEAKER_CHANGE_FIXTURE, fixtureSource: 'auto' })

  /**
   * 第 3 句 "Okay." 只有 400ms。原生齿轮选 2× 时，跳回句首后的下一跳轮询（200ms）
   * 读到的位置正好已经过了句末。只认"看到位置回到句内"才放开句末判断的话，
   * 这一圈的句末就被漏掉：视频带着同一个编号一路播过后面几句，三秒后才被拉回来。
   */
  test('2× 下 400ms 的一句：一直在这一句附近打转，不会播到后面几句去', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-loop').click()
    await window.getByTestId('opt-pause').click()
    await nativeRate(window, 2)
    await expect(player(window)).toHaveAttribute('data-rate', '2')

    const short = await bounds(window, 2)
    expect(short.end - short.start).toBeLessThanOrEqual(400)
    await replaySentence(window, 2)
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    // 盯四秒（比三秒的兜底长）：在页面里记下每次位置变化，取最远的一次
    const seen = await bar(window).evaluate(
      (el) =>
        new Promise<{ max: number; indexes: string[] }>((done) => {
          let max = 0
          const indexes = new Set<string>()
          const watch = new MutationObserver(() => {
            max = Math.max(max, Number(el.getAttribute('data-current-ms')))
            indexes.add(el.getAttribute('data-index') ?? '')
          })
          watch.observe(el, { attributes: true, attributeFilter: ['data-current-ms', 'data-index'] })
          setTimeout(() => {
            watch.disconnect()
            done({ max, indexes: [...indexes] })
          }, 4000)
        }),
    )
    expect(seen.indexes).toEqual(['2'])
    // 一跳轮询在 2× 下走 400ms，越过句末这么多是正常的；机器忙时轮询会晚，再放宽到一秒半。
    // 坏掉时会一路播到句末之后五秒多
    expect(seen.max).toBeLessThan(short.end + 1500)
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
  })
})

test.describe('「原声接我的」不受循环影响', () => {
  test('循环开着回听：原声播到句末接上录音，不重播、不换句', async ({ window }) => {
    await open(window)
    await installFakeMic(window)
    await window.getByTestId('opt-loop').click()

    await playToEndOf(window, 0)
    // 录一句（假麦克风：一段合成的音），这样才有东西可回听
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-rec', 'recording')
    await window.waitForTimeout(600)
    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-phase', 'done')
    await expect(window.getByTestId('shadow-hint')).toHaveText(
      '按空格再听一遍，按 → 去下一句。不满意按回车重录。',
    )

    await window.getByTestId('record-compare').click()
    await expect(bar(window)).toHaveAttribute('data-review', 'compare:original')
    // 这里不能快进：挪位置等于用户拖了进度，回听会跟着结束。老老实实等原声播完这一句
    await expect(bar(window)).toHaveAttribute('data-review', 'compare:mine', { timeout: 25_000 })
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(bar(window)).toHaveAttribute('data-paused', 'true')
  })
})

test.describe('速度', () => {
  test('切到 1.25× / 0.75×：播放器的倍速跟着变，时间真的走得快 / 慢', async ({ window }) => {
    await open(window)
    await window.getByTestId('opt-pause').click()
    await window.keyboard.press('Space')
    await expect(playing(window)).toBeVisible()

    await window.getByTestId('opt-rate-1.25').click()
    await expect(window.getByTestId('opt-rate-1.25')).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByTestId('opt-rate-1')).toHaveAttribute('aria-pressed', 'false')
    await expect(player(window)).toHaveAttribute('data-rate', '1.25')
    const fast = await measuredSpeed(window)
    expect(fast).toBeGreaterThan(1.13)
    expect(fast).toBeLessThan(1.37)

    await window.getByTestId('opt-rate-0.75').click()
    await expect(player(window)).toHaveAttribute('data-rate', '0.75')
    const slow = await measuredSpeed(window)
    expect(slow).toBeGreaterThan(0.65)
    expect(slow).toBeLessThan(0.85)
  })

  test('原生齿轮里改速度，这里跟着变；选了三档之外的值时一项都不选中', async ({ window, userDataDir }) => {
    await open(window)
    await window.getByTestId('opt-rate-1.25').click()
    await expect.poll(() => saved(userDataDir).rate).toBe('1.25')

    await nativeRate(window, 1.5)
    await expect(player(window)).toHaveAttribute('data-rate', '1.5')
    await expect(window.getByTestId('opt-rate').locator('[aria-pressed="true"]')).toHaveCount(0)
    // 三档之外的不记：下次打开还是 1.25×
    expect(saved(userDataDir).rate).toBe('1.25')

    await nativeRate(window, 0.75)
    await expect(window.getByTestId('opt-rate-0.75')).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => saved(userDataDir).rate).toBe('0.75')
  })

  test('三项都记得住：关掉再打开，开关和速度还在，速度已经设到新的播放器上', async ({
    window,
    userDataDir,
  }) => {
    await open(window)
    await window.getByTestId('opt-loop').click()
    await window.getByTestId('opt-pause').click()
    await window.getByTestId('opt-rate-1.25').click()
    await expect
      .poll(() => saved(userDataDir))
      .toEqual({ loop: '1', pauseAtEnd: '0', rate: '1.25' })

    const again = await relaunch(userDataDir)
    try {
      const w = await again.firstWindow()
      await w.waitForLoadState('domcontentloaded')
      await open(w)

      await expect(w.getByTestId('opt-loop')).toHaveAttribute('aria-checked', 'true')
      await expect(w.getByTestId('opt-pause')).toHaveAttribute('aria-checked', 'false')
      await expect(w.getByTestId('opt-rate-1.25')).toHaveAttribute('aria-pressed', 'true')
      await expect(player(w)).toHaveAttribute('data-rate', '1.25')

      // 不只是界面记得：真的按存下来的玩法在播（循环、不停）
      await w.keyboard.press('Space')
      await expect(w.getByTestId('shadow-sub')).toHaveText('单句循环中')
      const first = await bounds(w, 0)
      await seekTo(w, first.end - 400)
      await expect.poll(() => positionMs(w)).toBeGreaterThanOrEqual(first.end - 400)
      await expect
        .poll(() => positionMs(w), { timeout: 8000, intervals: [100] })
        .toBeLessThan(first.start + 1500)
      await expect(bar(w)).toHaveAttribute('data-index', '0')
    } finally {
      await again.close()
    }
  })
})

test.describe('首次上手引导期间', () => {
  test.use({ onboarded: false })

  test('这一行不显示；跳过引导之后出现', async ({ window }) => {
    await window.getByTestId('onboarding-next').click()
    await window.getByTestId('onboarding-mic-later').click()
    await expect(window.getByTestId('guide-banner')).toHaveAttribute('data-step', 'listen')
    await expect(bar(window)).toBeVisible()

    await expect(options(window)).toHaveCount(0)
    await expect(window.getByTestId('shadow-note')).toHaveCount(0)

    await window.getByTestId('guide-skip').click()
    await expect(window.getByTestId('guide-banner')).toHaveCount(0)
    await expect(options(window)).toBeVisible()
  })
})
