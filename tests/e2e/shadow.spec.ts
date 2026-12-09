import { existsSync } from 'node:fs'
import type { Page } from '@playwright/test'
import {
  expect,
  loadVideo,
  playToEndOf,
  positionMs,
  replaySentence,
  seekTo,
  shoot,
  test,
} from './fixtures'

/**
 * 逐句跟读的 E2E（v2.2，设计稿 Shadow）。跑在假播放器 + 本地字幕替身上。
 *
 * 假播放器按真实时钟推进，所以"播到句末真的会自动停下"是被真验证的，
 * 只是不用等真视频、也不联网。
 *
 * ## 和 v2.1 的区别
 *
 * 没有「跟读模式」开关了：**字幕就绪后就是逐句暂停**。「自动跟读」整个删掉。
 * 跟读控制在视频正下方，每个按钮上标着自己的快捷键；普通的播放键和进度条
 * 只在字幕还没好时以「先看一遍」的形式出现（见 player.spec.ts）。
 * 换句靠 上一句 / 下一句 / 句尾的重播按钮——点句子的文字不再重播。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(window: Page) {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

const bar = (window: Page) => window.getByTestId('shadow-bar')
const playing = (window: Page) =>
  window.locator('[data-testid="player-status"][data-status="playing"]')

/** 读某句的起止时间 */
async function bounds(window: Page, index: number) {
  const s = window.getByTestId('sentence').nth(index)
  return {
    start: Number(await s.getAttribute('data-start-ms')),
    end: Number(await s.getAttribute('data-end-ms')),
  }
}

test.describe('字幕就绪就是跟读', () => {
  test('没有「跟读模式」和「自动跟读」开关，跟读控制直接在视频下面', async ({ window }) => {
    await open(window)

    await expect(window.getByTestId('shadow-toggle')).toHaveCount(0)
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveCount(0)
    await expect(window.getByTestId('play-page')).toContainText('每句播完都会停下等你')
    await expect(window.getByTestId('play-page')).not.toContainText('自动跟读')

    await expect(bar(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('shadow-progress')).toHaveText('1 / 27')

    // 紧贴在视频正下方，上面一条 2px 墨色线
    const stage = (await window.getByTestId('player-stage').boundingBox())!
    const panel = (await bar(window).boundingBox())!
    expect(panel.y).toBeGreaterThanOrEqual(stage.y + stage.height)
    expect(panel.y - (stage.y + stage.height)).toBeLessThan(40)
    expect(Math.round(panel.x)).toBe(Math.round(stage.x))
    const line = await bar(window).evaluate((el) => {
      const cs = getComputedStyle(el)
      return `${cs.borderTopWidth} ${cs.borderTopColor}`
    })
    expect(line).toBe('2px rgb(18, 18, 18)')
  })

  test('跟读视图里没有普通播放条：没有大播放键，没有进度条', async ({ window }) => {
    await open(window)
    await expect(window.getByTestId('play-toggle')).toHaveCount(0)
    await expect(window.getByTestId('seek')).toHaveCount(0)
    await expect(window.locator('[data-testid="play-body"] input[type="range"]')).toHaveCount(0)
  })

  test('五个按钮按设计稿的顺序排，快捷键以小方框标在按钮里', async ({ window }) => {
    await open(window)

    const labels = await bar(window)
      .locator('.ep-shadow-actions button')
      .evaluateAll((els) => els.map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()))
    expect(labels).toEqual(['上一句 ←', '重复本句 R', '开始录音 回车', '继续 空格', '下一句 →'])

    // 键位是按钮**里面**的一个带边框的小方框，不是悬停提示
    for (const id of ['shadow-prev', 'shadow-repeat', 'record-toggle', 'shadow-continue', 'shadow-next']) {
      const kbd = window.getByTestId(id).locator('.ep-kbd')
      await expect(kbd).toBeVisible()
      expect(await kbd.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe('solid')
      await expect(window.getByTestId(id)).not.toHaveAttribute('title', /.+/)
    }

    await expect(window.getByTestId('shadow-note')).toHaveText(
      '每句播完都会停下等你。什么时候开始录、什么时候结束，都由你按回车决定。录音只存在这台电脑上。',
    )
  })

  test('刚加载完视频停着：状态说等你开始，按空格从第 1 句播起', async ({ window }) => {
    await open(window)

    await expect(bar(window)).toHaveAttribute('data-phase', 'waiting')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 等你开始')
    await expect(window.getByTestId('shadow-sub')).toHaveText('按空格播这一句')

    await window.keyboard.press('Space')

    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-phase', 'playing')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 1 句 · 正在播原声')
    await expect(window.getByTestId('shadow-sub')).toHaveText('播完会停下等你')
    await expect(window.getByTestId('shadow-hint')).toHaveText('这一句播完会自动停下。')
  })

  test.describe('没有字幕', () => {
    test.use({ fixtureCaptions: 'none' })

    test('没有跟读控制，视频下面还是「先看一遍」', async ({ window }) => {
      await loadVideo(window, URL)
      await expect(window.getByTestId('transcript-error')).toBeVisible()
      await expect(bar(window)).toHaveCount(0)
      await expect(window.getByTestId('play-toggle')).toBeVisible()
    })
  })
})

test.describe('逐句暂停', () => {
  test('播到当前句末尾会自动暂停，状态变成「轮到你了」', async ({ window }) => {
    await open(window)

    const b = await bounds(window, 1)
    await replaySentence(window, 1)
    await seekTo(window, b.end - 1500)
    await expect(playing(window)).toBeVisible()

    // 轮询是 200ms 一次，越过句末后很快就该停
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
      timeout: 6000,
    })
    await expect(playing(window)).toHaveCount(0)
    await expect(bar(window)).toHaveAttribute('data-phase', 'turn')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 2 句 · 轮到你了')
    await expect(window.getByTestId('shadow-sub')).toHaveText('跟着读一遍')
    await expect(window.getByTestId('shadow-progress')).toHaveText('2 / 27')

    // 确实停在了这句末尾之后，而不是别的地方
    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(b.end)
    expect(at).toBeLessThan(b.end + 1500)
    // 真的停住了
    await window.waitForTimeout(600)
    expect(await positionMs(window)).toBe(at)

    const shot = await shoot(window, 'shadow-paused')
    expect(existsSync(shot)).toBe(true)
  })

  /**
   * 「继续」**只在轮到用户时才是主要按钮**。播放中它是次要样式——
   * 一直画成最醒目的按钮，等于把"现在轮到你"这个信号用废了。
   * 量的是真实的底色，不是 class。
   */
  test('「继续」播放中是次要按钮，停在句末时变成这一屏唯一的主要按钮', async ({ window }) => {
    await open(window)
    const btn = window.getByTestId('shadow-continue')
    const bg = () => btn.evaluate((el) => getComputedStyle(el).backgroundColor)

    await replaySentence(window, 1)
    await expect(playing(window)).toBeVisible()
    await expect(btn).toHaveAttribute('data-primary', 'false')
    expect(await bg()).toBe('rgb(255, 255, 255)')
    await expect(window.locator('[data-testid="play-body"] button.ep-btn.primary')).toHaveCount(0)

    await playToEndOf(window, 1)
    await expect(btn).toHaveAttribute('data-primary', 'true')
    expect(await bg()).toBe('rgb(18, 18, 18)')
    await expect(window.locator('[data-testid="play-body"] button.ep-btn.primary')).toHaveCount(1)
  })

  test('停在句末时当前句的标记仍停在这一句，不会提前跳到下一句', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    // 此刻播放位置已经越过第 2 句末尾、落进第 3 句的区间了，
    // 按播放位置标记就会提前跳走——这里必须还是第 2 句。
    await expect(window.locator('[data-testid="transcript"]')).toHaveAttribute(
      'data-active-index',
      '1',
    )
    await expect(window.getByTestId('sentence').nth(1)).toHaveAttribute('data-active', 'true')
  })

  test('按「继续」播下一句', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    const next = await bounds(window, 2)
    await window.getByTestId('shadow-continue').click()

    await expect(playing(window)).toBeVisible()
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(window.getByTestId('shadow-state')).toHaveText('第 3 句 · 正在播原声')
    // 自动推进来的，不是用户点名的
    await expect(bar(window)).toHaveAttribute('data-sticky', '')

    const at = await positionMs(window)
    expect(at).toBeGreaterThanOrEqual(next.start)
    expect(at).toBeLessThan(next.start + 2000)
  })

  test('读到最后一句后「继续」不会卡住', async ({ window }) => {
    await open(window)

    const count = await window.getByTestId('sentence').count()
    await replaySentence(window, count - 1)
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
    // 最后一句上没有下一句
    await expect(window.getByTestId('shadow-next')).toBeDisabled()

    await window.getByTestId('shadow-continue').click()

    // 不再拦截，继续正常播放
    await expect(window.getByTestId('shadow-state')).toHaveText('已读到末尾')
    await expect(bar(window)).toHaveAttribute('data-phase', 'ended')
    await expect(playing(window)).toBeVisible()

    // 「上一句」能回到最后一句
    await window.getByTestId('shadow-prev').click()
    await expect(bar(window)).toHaveAttribute('data-index', String(count - 1))
  })
})

test.describe('快捷键', () => {
  test('空格 = 继续', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)

    const next = await bounds(window, 2)
    await window.keyboard.press('Space')

    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-state')).toHaveText('第 3 句 · 正在播原声')
    expect(await positionMs(window)).toBeGreaterThanOrEqual(next.start)
  })

  test('R = 重复本句：回到本句开头重播，不推进', async ({ window }) => {
    await open(window)

    const b = await bounds(window, 1)
    await replaySentence(window, 1)
    await seekTo(window, b.end - 1500)
    await expect.poll(() => positionMs(window)).toBeGreaterThan(b.start + 500)

    await window.keyboard.press('r')

    await expect.poll(() => positionMs(window)).toBeLessThan(b.start + 1200)
    expect(await positionMs(window)).toBeGreaterThanOrEqual(b.start)
    await expect(playing(window)).toBeVisible()
    await expect(window.getByTestId('shadow-state')).toHaveText('第 2 句 · 正在播原声')

    // 按钮和键是同一件事：停在句末后点「重复本句」也回到句首
    await playToEndOf(window, 1)
    await window.getByTestId('shadow-repeat').click()
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
    await expect(bar(window)).toHaveAttribute('data-index', '1')
    await expect.poll(() => positionMs(window)).toBeLessThan(b.start + 1200)
  })

  test('← / → = 上一句 / 下一句：从那一句的开头播起', async ({ window }) => {
    await open(window)
    await replaySentence(window, 3)
    await expect(bar(window)).toHaveAttribute('data-index', '3')

    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '4')
    const four = await bounds(window, 4)
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(four.start)
    expect(await positionMs(window)).toBeLessThan(four.start + 1500)
    await expect(playing(window)).toBeVisible()
    // 用户点名要的那一句：哪怕按规则本该跳过也照常停
    await expect(bar(window)).toHaveAttribute('data-sticky', '4')

    await window.keyboard.press('ArrowLeft')
    await window.keyboard.press('ArrowLeft')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    const two = await bounds(window, 2)
    await expect.poll(() => positionMs(window)).toBeLessThan(two.start + 1500)

    // 按钮同理
    await window.getByTestId('shadow-next').click()
    await expect(bar(window)).toHaveAttribute('data-index', '3')
    await window.getByTestId('shadow-prev').click()
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    // 第一句上再「上一句」就是重播第一句，不会跑到 -1
    await replaySentence(window, 0)
    await window.keyboard.press('ArrowLeft')
    await expect(bar(window)).toHaveAttribute('data-index', '0')
  })

  /** 停在句末时按 → 是**跳过**，不是"读完了"：和「继续」不一样，它不揭开遮盖（见 mask.spec） */
  test('停在句末时 → 也能走', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)
    await window.keyboard.press('ArrowRight')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-paused', 'false')
  })

  test('M = 切换遮盖：一下遮上，再一下回到不遮盖', async ({ window }) => {
    await open(window)
    const first = window.getByTestId('sentence').first()
    await expect(first).toHaveAttribute('data-masked', 'false')

    await window.keyboard.press('m')
    await expect(first).toHaveAttribute('data-masked', 'true')
    await expect(first.getByTestId('masked-word').first()).toBeVisible()

    await window.keyboard.press('m')
    await expect(first).toHaveAttribute('data-masked', 'false')
    await expect(window.getByTestId('masked-word')).toHaveCount(0)
  })

  /**
   * 在输入框里打字时不抢键。跟读视图里有一个输入框（字幕栏底部的手动查词）：
   * 在里面打 r / l / c / m / 空格 / 方向键，都只是打字。
   */
  test('在输入框里打字时一个键都不抢', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    const input = window.getByTestId('dict-search-input')
    await input.click()
    await window.keyboard.type('r l c m')
    await window.keyboard.press('ArrowLeft')
    await window.keyboard.press('ArrowRight')

    await expect(input).toHaveValue('r l c m')
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-sticky', '2')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-masked', 'false')
  })

  /** ⌘R 是刷新、⌘C 是复制——带修饰键的组合不是我们的 */
  test('带 ⌘ / Ctrl 的组合键不当快捷键', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    const b = await bounds(window, 2)
    await seekTo(window, b.start + 2000)

    await window.keyboard.press('Control+m')
    await window.keyboard.press('Control+ArrowRight')

    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-masked', 'false')
  })

  /**
   * 刚用鼠标点过「继续」，焦点还留在那个按钮上，这时按空格：要的是"再继续一句"。
   * 不处理的话浏览器会把空格当成"再点一次有焦点的按钮"，和快捷键叠在一起**一次走两句**。
   */
  test('鼠标点过「继续」之后再按空格，只往下走一句', async ({ window }) => {
    await open(window)
    await playToEndOf(window, 1)
    await window.getByTestId('shadow-continue').click()
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    const b = await bounds(window, 2)
    await seekTo(window, b.end - 600)
    await expect(
      window.locator('[data-testid="shadow-bar"][data-paused="true"][data-index="2"]'),
    ).toBeVisible({ timeout: 8000 })

    await window.keyboard.press('Space')
    await expect(bar(window)).toHaveAttribute('data-index', '3')
    await window.waitForTimeout(400)
    await expect(bar(window)).toHaveAttribute('data-index', '3')
  })

  test('切到生词本时快捷键不动跟读', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await window.getByTestId('tab-vocab').click()
    await window.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())

    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('m')

    await window.getByTestId('tab-play').click()
    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('sentence').first()).toHaveAttribute('data-masked', 'false')
  })
})

test.describe('句尾的重播按钮', () => {
  test('鼠标移到某一句上才显出来；点它就从那一句的开头播起', async ({ window }) => {
    await open(window)
    const row = window.getByTestId('sentence').nth(5)
    const btn = row.getByTestId('sentence-replay')
    const opacity = () => btn.evaluate((el) => getComputedStyle(el).opacity)

    expect(await opacity()).toBe('0')
    await row.hover()
    await expect.poll(opacity).toBe('1')

    const target = await bounds(window, 5)
    await btn.click()

    await expect(window.getByTestId('shadow-state')).toHaveText('第 6 句 · 正在播原声')
    await expect(bar(window)).toHaveAttribute('data-index', '5')
    await expect(bar(window)).toHaveAttribute('data-sticky', '5')
    await expect.poll(() => positionMs(window)).toBeGreaterThanOrEqual(target.start)
  })

  test('键盘能聚焦到它，聚焦时也显出来，回车就重播', async ({ window }) => {
    await open(window)
    const btn = window.getByTestId('sentence').nth(4).getByTestId('sentence-replay')

    expect(await btn.evaluate((el) => (el as HTMLButtonElement).tabIndex)).toBe(0)
    await expect(btn).toHaveAttribute('aria-label', '从第 5 句重播')

    // 用键盘走到它（Tab），而不是 focus()：:focus-visible 只认键盘来的焦点
    await window.getByTestId('sentence').nth(3).getByTestId('sentence-replay').focus()
    await window.keyboard.press('Tab')
    await expect(btn).toBeFocused()
    await expect.poll(() => btn.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')

    await window.keyboard.press('Enter')
    await expect(bar(window)).toHaveAttribute('data-index', '4')
  })

  test('句子前面没有任何图标；重播按钮不进句子的文本', async ({ window }) => {
    await open(window)
    const row = window.getByTestId('sentence').nth(2)
    const info = await row.evaluate((el) => ({
      first: (el.firstElementChild as HTMLElement).dataset.testid,
      text: el.textContent,
      inner: (el.querySelector('[data-testid="sentence-text"]') as HTMLElement).textContent,
      before: getComputedStyle(el.querySelector('[data-testid="sentence-text"]')!, '::before').content,
    }))
    expect(info.first).toBe('sentence-text')
    expect(info.text).toBe(info.inner)
    expect(info.before).toBe('none')
  })

  /**
   * 点句子的**文字**不再重播（评估报告 E1）：文字区域是用来选词的，
   * 以前选词的第一下点击会先把视频跳走。
   */
  test('点句子的文字不会重播、不会换句', async ({ window }) => {
    await open(window)
    await replaySentence(window, 2)
    await expect(bar(window)).toHaveAttribute('data-index', '2')

    await window.getByTestId('sentence').nth(6).getByTestId('sentence-text').click()
    await window.waitForTimeout(400)

    await expect(bar(window)).toHaveAttribute('data-index', '2')
    await expect(bar(window)).toHaveAttribute('data-sticky', '2')
    expect(
      await window
        .getByTestId('sentence-text')
        .first()
        .evaluate((el) => getComputedStyle(el).cursor),
    ).toBe('text')
  })
})
