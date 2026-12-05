import { existsSync } from 'node:fs'
import {
  expect,
  LONG_CAPTIONS_FIXTURE,
  loadVideo,
  positionMs,
  seekTo,
  shoot,
  test,
} from './fixtures'

/**
 * M4 全文视图：按句排版、当前句高亮、点句回切、自动滚动。
 * 跑在假播放器 + 本地字幕替身上：离线、确定性。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 加载视频并等全文视图就绪 */
async function open(window: Parameters<typeof loadVideo>[0]) {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

/** 当前高亮句是否完整落在滚动容器的可见区域内 */
function activeVisible(window: Parameters<typeof loadVideo>[0]) {
  return window.evaluate(() => {
    const box = document.querySelector('[data-testid="transcript-body"]')
    const el = box?.querySelector('[data-active="true"]')
    if (!box || !el) return null
    const b = box.getBoundingClientRect()
    const e = el.getBoundingClientRect()
    return e.top >= b.top - 1 && e.bottom <= b.bottom + 1
  })
}

test('全文按句排版，而不是原样列出字幕条', async ({ window }) => {
  await open(window)

  const panel = window.locator('[data-testid="transcript"]')
  const units = Number(await panel.getAttribute('data-unit-count'))
  const cues = Number(await panel.getAttribute('data-cue-count'))

  // 断句把碎片化的字幕合成了句子，所以句子数明显少于字幕条数
  expect(units).toBeGreaterThan(0)
  expect(units).toBeLessThan(cues)
  expect(await window.getByTestId('sentence').count()).toBe(units)

  // 句子是成句的文本，不是 "thank" 这种碎片
  const first = (await window.getByTestId('sentence').first().textContent()) ?? ''
  expect(first.trim().split(/\s+/).length).toBeGreaterThan(5)

  const shot = await shoot(window, 'transcript-view')
  expect(existsSync(shot)).toBe(true)
})

test('点任意一句，跳到那句的起始时间并从那里重播', async ({ window }) => {
  await open(window)

  const target = window.getByTestId('sentence').nth(4)
  const startMs = Number(await target.getAttribute('data-start-ms'))
  expect(startMs).toBeGreaterThan(0)

  await target.click()

  // 跳过去了
  await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(startMs)
  expect(await positionMs(window)).toBeLessThan(startMs + 3000)
  // 并且真的开始播了（"回切重播"，不是只把进度条挪过去）
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  // 被点的那句成为当前句
  await expect(target).toHaveAttribute('data-active', 'true')
})

test('点靠后的句子再点靠前的句子，能真的回切', async ({ window }) => {
  await open(window)

  const later = window.getByTestId('sentence').nth(8)
  await later.click()
  const afterLater = await positionMs(window)

  const earlier = window.getByTestId('sentence').nth(1)
  const earlierStart = Number(await earlier.getAttribute('data-start-ms'))
  await earlier.click()

  await expect.poll(() => positionMs(window)).toBeLessThan(afterLater)
  expect(await positionMs(window)).toBeGreaterThanOrEqual(earlierStart)
  await expect(earlier).toHaveAttribute('data-active', 'true')
})

test('播放推进时高亮自动切到下一句', async ({ window }) => {
  await open(window)

  // 停在下一句开始前 1 秒左右，不用等十几秒
  const next = window.getByTestId('sentence').nth(3)
  const nextStart = Number(await next.getAttribute('data-start-ms'))
  await seekTo(window, nextStart - 1000)

  const panel = window.locator('[data-testid="transcript"]')
  await expect(panel).toHaveAttribute('data-active-index', '2')

  await window.getByTestId('play-toggle').click()
  await expect(panel).toHaveAttribute('data-active-index', '3', { timeout: 10_000 })
  await expect(next).toHaveAttribute('data-active', 'true')
})

test('第一句开始之前不高亮任何句子', async ({ window }) => {
  await open(window)

  const panel = window.locator('[data-testid="transcript"]')
  await expect(panel).toHaveAttribute('data-active-index', '-1')
  await expect(window.locator('[data-testid="sentence"][data-active="true"]')).toHaveCount(0)
})

/**
 * 滚动相关用例用更长的字幕：默认那份只溢出几十像素，
 * 当前句永远在可见区内，自动滚动根本不会触发——验了个寂寞。
 */
test.describe('长文本的滚动', () => {
  test.use({ fixtureCaptions: LONG_CAPTIONS_FIXTURE })

  test('内容确实超出容器，需要滚动才能读完', async ({ window }) => {
    await open(window)
    const box = window.getByTestId('transcript-body')
    const geo = await box.evaluate((el) => ({
      scrollable: el.scrollHeight - el.clientHeight,
      client: el.clientHeight,
    }))
    // 至少能滚一屏，否则下面两条用例验不到东西
    expect(geo.scrollable, '文本不够长，滚动用例验不到东西').toBeGreaterThan(geo.client)
  })

  test('开着跟随时，当前句会自动滚进可见区', async ({ window }) => {
    await open(window)
    const box = window.getByTestId('transcript-body')
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-follow', 'true')

    // 先滚回顶部，再跳到最后一句——不自动滚的话它会留在视野之外
    await box.evaluate((el) => el.scrollTo({ top: 0, behavior: 'auto' }))
    const last = window.getByTestId('sentence').last()
    await seekTo(window, Number(await last.getAttribute('data-start-ms')))

    await expect.poll(() => activeVisible(window), { timeout: 5000 }).toBe(true)
    expect(await box.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  })

  test('关掉跟随后就不再自动滚', async ({ window }) => {
    await open(window)
    const box = window.getByTestId('transcript-body')

    await window.getByTestId('follow-toggle').click()
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-follow', 'false')

    await box.evaluate((el) => el.scrollTo({ top: 0, behavior: 'auto' }))
    const last = window.getByTestId('sentence').last()
    await seekTo(window, Number(await last.getAttribute('data-start-ms')))

    // 高亮照样跟着走，只是不再动滚动条
    await expect(window.locator('[data-testid="sentence"][data-active="true"]')).toHaveCount(1)
    await window.waitForTimeout(800)
    expect(await box.evaluate((el) => el.scrollTop)).toBe(0)
  })
})

test('没加载视频时点句子不会崩', async ({ window }) => {
  // 只抓字幕、不进播放器：直接调 IPC 填充全文视图
  await window.getByTestId('url-input').fill(URL)
  await window.getByTestId('load-button').click()
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

  await window.getByTestId('sentence').first().click()
  await expect(window.getByTestId('transcript')).toBeVisible()
})
