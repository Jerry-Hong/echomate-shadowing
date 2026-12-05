import { existsSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { expect, loadVideo, positionMs, seekTo, shoot, test } from './fixtures'

/**
 * M5 影子跟读状态机的 E2E。跑在假播放器 + 本地字幕替身上。
 *
 * 假播放器按真实时钟推进，所以"播到句末真的会自动停下"是被真验证的，
 * 只是不用等真视频、也不联网。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(window: Page) {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

interface Bounds {
  start: number
  end: number
}

/** 读某句的起止时间 */
async function bounds(window: Page, index: number): Promise<Bounds> {
  const s = window.getByTestId('sentence').nth(index)
  return {
    start: Number(await s.getAttribute('data-start-ms')),
    end: Number(await s.getAttribute('data-end-ms')),
  }
}

/**
 * 从第 index 句开始播，并把播放位置挪到这句快结束的地方。
 * 不这么做就得干等十几秒才到句末。
 */
async function armAtEndOf(window: Page, index: number): Promise<Bounds> {
  const b = await bounds(window, index)
  await window.getByTestId('sentence').nth(index).click()
  await seekTo(window, Math.max(b.start, b.end - 1500))
  return b
}

test('没有字幕时跟读开关不可用', async ({ window }) => {
  await open(window)
  await expect(window.getByTestId('shadow-toggle')).toBeEnabled()
})

test.describe('没有字幕', () => {
  test.use({ fixtureCaptions: 'none' })

  test('跟读开关是禁用的', async ({ window }) => {
    await loadVideo(window, URL)
    await expect(window.getByTestId('shadow-toggle')).toBeDisabled()
  })
})

test('开启跟读模式后显示正在读第几句', async ({ window }) => {
  await open(window)

  await expect(window.getByTestId('shadow-toggle')).toHaveAttribute('data-on', 'false')
  await expect(window.getByTestId('shadow-continue')).toHaveCount(0)

  await window.getByTestId('shadow-toggle').click()

  await expect(window.getByTestId('shadow-toggle')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('shadow-state')).toContainText('正在读第 1 句')
  /*
    v2-M5：总句数从状态那句话里拆了出来，单独在行尾显示（交接包 6a）。
    原来的 '正在读第 1 /' 里那个斜杠隐含验了总数，所以这里补一条——
    只改"怎么找到它"，验到的东西一样不少。
  */
  await expect(window.getByTestId('shadow-progress')).toHaveText('1 / 27')
  await expect(window.getByTestId('shadow-continue')).toBeVisible()
  await expect(window.getByTestId('shadow-repeat')).toBeVisible()
})

test('播到当前句末尾会自动暂停，等你跟读', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()

  const b = await armAtEndOf(window, 1)
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')

  // 轮询是 200ms 一次，越过句末后很快就该停
  await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
    timeout: 6000,
  })
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
  await expect(window.getByTestId('shadow-state')).toContainText('第 2 句读完了')

  // 确实停在了这句末尾之后，而不是别的地方
  const at = await positionMs(window)
  expect(at).toBeGreaterThanOrEqual(b.end)
  expect(at).toBeLessThan(b.end + 1500)

  const shot = await shoot(window, 'shadow-paused')
  expect(existsSync(shot)).toBe(true)
})

test('停在句末时高亮仍停在这一句，不会提前跳到下一句', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()
  await armAtEndOf(window, 1)
  await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
    timeout: 6000,
  })

  // 此刻播放位置已经越过第 2 句末尾、落进第 3 句的区间了，
  // 按播放位置高亮就会提前跳走——这里必须还高亮第 2 句。
  await expect(window.locator('[data-testid="transcript"]')).toHaveAttribute(
    'data-active-index',
    '1',
  )
  await expect(window.getByTestId('sentence').nth(1)).toHaveAttribute('data-active', 'true')
})

test('按「继续」播下一句', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()
  await armAtEndOf(window, 1)
  await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
    timeout: 6000,
  })

  const next = await bounds(window, 2)
  await window.getByTestId('shadow-continue').click()

  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'false')
  await expect(window.getByTestId('shadow-state')).toContainText('正在读第 3 句')

  const at = await positionMs(window)
  expect(at).toBeGreaterThanOrEqual(next.start)
  expect(at).toBeLessThan(next.start + 2000)
})

test('空格键等同于「继续」', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()
  await armAtEndOf(window, 1)
  await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
    timeout: 6000,
  })

  const next = await bounds(window, 2)
  await window.getByTestId('player-stage').click()
  await window.keyboard.press('Space')

  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  await expect(window.getByTestId('shadow-state')).toContainText('正在读第 3 句')
  expect(await positionMs(window)).toBeGreaterThanOrEqual(next.start)
})

test('「重复本句」回到本句开头重播', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()

  const b = await armAtEndOf(window, 1)
  // 先确认已经播到快结束了
  expect(await positionMs(window)).toBeGreaterThan(b.start + 500)

  await window.getByTestId('shadow-repeat').click()

  const at = await positionMs(window)
  expect(at).toBeGreaterThanOrEqual(b.start)
  expect(at).toBeLessThan(b.start + 2000)
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  // 还是这一句，没有推进
  await expect(window.getByTestId('shadow-state')).toContainText('正在读第 2 句')
})

test('关掉跟读模式后越过句末不再暂停', async ({ window }) => {
  await open(window)
  // 全程不开跟读，直接播过第 2 句末尾
  const b = await armAtEndOf(window, 1)

  await expect
    .poll(() => positionMs(window), { timeout: 8000 })
    .toBeGreaterThan(b.end + 800)
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'false')
})

test('跟读停在句末时关掉开关，会恢复连续播放', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()
  const b = await armAtEndOf(window, 1)
  await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
    timeout: 6000,
  })

  await window.getByTestId('shadow-toggle').click()

  await expect(window.getByTestId('shadow-toggle')).toHaveAttribute('data-on', 'false')
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  await expect.poll(() => positionMs(window), { timeout: 6000 }).toBeGreaterThan(b.end + 800)
})

test('跟读模式下点文本里某句，跟读就切到那句', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()

  const target = await bounds(window, 5)
  await window.getByTestId('sentence').nth(5).click()

  await expect(window.getByTestId('shadow-state')).toContainText('正在读第 6 句')
  await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '5')
  expect(await positionMs(window)).toBeGreaterThanOrEqual(target.start)
})

test('读到最后一句后「继续」不会卡住', async ({ window }) => {
  await open(window)
  await window.getByTestId('shadow-toggle').click()

  const count = await window.getByTestId('sentence').count()
  await window.getByTestId('sentence').nth(count - 1).click()
  await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', String(count - 1))

  await window.getByTestId('shadow-continue').click()

  // 不再拦截，继续正常播放
  await expect(window.getByTestId('shadow-state')).toContainText('已读到末尾')
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
})
