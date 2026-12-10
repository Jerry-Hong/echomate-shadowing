import { existsSync } from 'node:fs'
import type { Frame, Page } from '@playwright/test'
import { expect, positionMs, replaySentence, shoot, test, fillUrl } from './fixtures'

/**
 * @live —— 真实 YouTube 播放。默认 npm run verify 不跑（慢、要联网、会因别人的故障而红），
 * 用 npm run e2e:live 单独跑。
 *
 * 它验证的是假播放器验证不了的那部分：CSP 是否放行、IFrame API 能否加载、
 * file:// 这个 origin 下 YouTube 播放器能否正常工作。
 */

test.use({ fakePlayer: false })
test.describe.configure({ timeout: 120_000 })

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test('@live 真实 YouTube 视频能加载、播放、暂停', async ({ window }) => {
  const consoleErrors: string[] = []
  window.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()

  // 加载真播放器要装脚本、建 iframe、握手，给足时间
  await window
    .locator('[data-testid="player-status"][data-status="ready"]')
    .waitFor({ timeout: 60_000 })

  await expect(window.getByTestId('player-error')).toHaveCount(0)
  // 真的建出了 YouTube 的 iframe，而不是停在占位符
  await expect(window.locator('.stage iframe')).toHaveCount(1)

  /*
    应用自己不画播放键和进度条（用的是视频上的原生控件），所以这里用空格键来播 / 停：
    字幕还没好时空格就是普通的播放 / 暂停，走的是同一个播放器接口。
    位置真的在走，说明和播放器的通信是通的。
    ⚠️ 原生控件本身（点 iframe 里的播放键、拖它的进度条）这里点不到——
    那是 YouTube 的界面，位置和结构都不归我们管，只能真机上手验。
  */
  const status = window.getByTestId('player-status')
  await window.keyboard.press('Space')
  await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 30_000 })
  await expect.poll(() => positionMs(window), { timeout: 30_000 }).toBeGreaterThan(1500)

  await window.keyboard.press('Space')
  await expect(status).toHaveAttribute('data-status', 'paused', { timeout: 15_000 })

  const shot = await shoot(window, 'player-live')
  expect(existsSync(shot)).toBe(true)

  // CSP 拦截会以 console error 的形式出现，很容易被忽略成"看起来能播"
  const csp = consoleErrors.filter((t) => /Content Security Policy|Refused to/i.test(t))
  expect(csp, `CSP 拦截了资源：\n${csp.join('\n')}`).toEqual([])
})

/** YouTube 播放器所在的那个（跨域）iframe */
function youtubeFrame(page: Page): Frame {
  const f = page.frames().find((fr) => /youtube(-nocookie)?\.com\/embed\//.test(fr.url()))
  if (!f) throw new Error('没找到 YouTube 的 iframe')
  return f
}

/**
 * 进 iframe 里看自带字幕的真实状态。
 *
 * ⚠️ 不能在外层用 player.getOption('captions', 'track') 看：那是 iframe 推过来的缓存，
 * 关掉之后它还停在旧值。只有 iframe 里的 movie_player 和 DOM 是真的。
 * CC 键有两套皮：老的 .ytp-subtitles-button，新的（实测 2026-12 的嵌入页）.ytmClosedCaptioningButtonButton。
 */
async function nativeCaptions(page: Page): Promise<{ on: boolean; pressed: string | null; text: string }> {
  return youtubeFrame(page).evaluate(() => {
    const p = document.getElementById('movie_player') as unknown as {
      getOption?: (m: string, o: string) => { languageCode?: string } | undefined
    } | null
    const btn = document.querySelector('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton')
    const segs = [...document.querySelectorAll('.ytp-caption-segment')]
    return {
      on: Boolean(p?.getOption?.('captions', 'track')?.languageCode),
      pressed: btn?.getAttribute('aria-pressed') ?? null,
      text: segs.map((s) => (s as HTMLElement).innerText).join(' ').trim(),
    }
  })
}

/** 在 iframe 里点一下 CC 键——就是用户自己点的那一下 */
async function clickNativeCC(page: Page): Promise<void> {
  await youtubeFrame(page).evaluate(() => {
    const btn = document.querySelector('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton')
    if (!btn) throw new Error('没找到 CC 键')
    ;(btn as HTMLElement).click()
  })
}

/** 播到 ms 之后为止，一路上每 300ms 看一次自带字幕，返回所有采样 */
async function sampleUntil(page: Page, ms: number) {
  const samples: { at: number; on: boolean; pressed: string | null; text: string }[] = []
  const deadline = Date.now() + 40_000
  for (;;) {
    const at = await positionMs(page)
    samples.push({ at, ...(await nativeCaptions(page)) })
    if (at > ms) return samples
    if (Date.now() > deadline) throw new Error(`40 秒内没播到 ${ms}ms：${JSON.stringify(samples.slice(-3))}`)
    await page.waitForTimeout(300)
  }
}

/*
  YouTube 自带字幕默认关掉（应用右边有自己的字幕栏，画面上再叠一层会把遮盖的词露出来）。

  "会自动开字幕"的状态不用特意造：嵌入播放器第一次播放就把 yt-player-caption-persistence
  记成 true（实测全新 profile 也是），之后每个视频都自动开——用户报的就是这个。
  第二个视频之前再让"用户"点一次 CC，把这个记忆坐实成 true，就是用户那边的样子。

  替身字幕（Stanford）第一段话从 7.5s 开始，所以一路看到 9.5s：
  字幕要是开着，这时画面上一定已经有字了（后半段"用户点 CC"那里就是对照）。
*/
test('@live YouTube 自带字幕默认关；用户自己点 CC 打开后不跟他抢', async ({ window }) => {
  const status = window.getByTestId('player-status')

  async function openAndPlay() {
    await fillUrl(window, URL)
    await window.getByTestId('load-button').click()
    await window
      .locator('[data-testid="player-status"][data-status="ready"]')
      .waitFor({ timeout: 60_000 })
    await window.keyboard.press('Space')
    await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 30_000 })
  }

  function expectAllOff(samples: Awaited<ReturnType<typeof sampleUntil>>, when: string) {
    const bad = samples.filter((s) => s.on || s.pressed === 'true' || s.text !== '')
    expect(bad, `${when}：自带字幕开着\n${JSON.stringify(bad.slice(0, 3))}`).toEqual([])
  }

  // 1. 打开视频播放：一路上画面上都没有自带字幕
  await openAndPlay()
  expectAllOff(await sampleUntil(window, 9500), '第一次打开')

  // 2. 从句首重播（seek + play）：还是关的
  await replaySentence(window, 0)
  await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 15_000 })
  expectAllOff(await sampleUntil(window, 9500), '从句首重播')

  // 3. 用户自己点 CC 打开：之后重播、继续播都不能被我们关掉，而且画面上真的出字了
  await clickNativeCC(window)
  await expect.poll(async () => (await nativeCaptions(window)).on).toBe(true)
  await replaySentence(window, 0)
  await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 15_000 })
  const userOn = await sampleUntil(window, 9500)
  const turnedOff = userOn.filter((s) => !s.on || s.pressed === 'false')
  expect(turnedOff, `用户开的字幕被关掉了\n${JSON.stringify(turnedOff.slice(0, 3))}`).toEqual([])
  // 对照：同一段时间里字幕开着的话，画面上确实有字——上面"没有字"的断言才有分量
  expect(userOn.some((s) => s.text !== '')).toBe(true)

  // 4. 换一次视频（播放器重建，iframe 记住的是"字幕开着"）：又默认关了
  await openAndPlay()
  expectAllOff(await sampleUntil(window, 9500), '用户开过 CC 之后再打开视频')
})
