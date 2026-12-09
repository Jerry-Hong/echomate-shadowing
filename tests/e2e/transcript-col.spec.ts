import type { Page } from '@playwright/test'
import { expect, openTranscriptInfo, shoot, test, unhover } from './fixtures'

/**
 * 字幕列：跟读卡片、遮盖分段控件、字幕信息行与「更多…」浮层
 * （v2-M5 §7.1 第 1 / 6 / 7 条，交接包 6a）。
 *
 * 这一组盯的是**看得见的那几件事**，不是"有没有这个 class"：
 *
 * | 要验的 | 坏掉时用户看到的 | 怎么验 |
 * |---|---|---|
 * | 停在句末整张卡变色 | "该你了"这个信号没了 | 量卡片的计算样式 |
 * | 「继续」只在停下时是主按钮 | 它一直最醒目，信号用废了 | 量两种状态下的底色 |
 * | 信息行一行放得下 | 折行把全文挤下去 | 量 scrollWidth / clientWidth |
 * | 浮层里五项都在 | 搬家时漏掉一项，没人发现 | 逐项验文案 |
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function openVideo(page: Page) {
  await page.getByTestId('url-input').fill(URL)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

/** 一个 440Hz 的真 WAV。和 recording.spec 用的是同一套字节 */
function toneWav(ms = 3000): number[] {
  const rate = 16_000
  const n = Math.round((rate * ms) / 1000)
  const bytes: number[] = []
  const push32 = (v: number) => bytes.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255)
  const push16 = (v: number) => bytes.push(v & 255, (v >> 8) & 255)
  const ascii = (t: string) => [...t].forEach((c) => bytes.push(c.charCodeAt(0)))
  ascii('RIFF')
  push32(36 + n * 2)
  ascii('WAVE')
  ascii('fmt ')
  push32(16)
  push16(1)
  push16(1)
  push32(rate)
  push32(rate * 2)
  push16(2)
  push16(16)
  ascii('data')
  push32(n * 2)
  for (let i = 0; i < n; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000)
    push16(v < 0 ? v + 0x10000 : v)
  }
  return bytes
}

const bg = async (page: Page, testId: string) => {
  // 读底色之前先清 hover（BACKLOG #54）：这些卡片和按钮都有 :hover 样式
  await unhover(page)
  return page.getByTestId(testId).evaluate((el) => getComputedStyle(el).backgroundColor)
}

test('跟读模式关：只有两个开关和一句说明，自动跟读是禁用的', async ({ window }) => {
  await openVideo(window)

  const card = window.getByTestId('shadow-bar')
  await expect(card).toHaveAttribute('data-mode', 'false')
  await expect(window.getByTestId('shadow-off-hint')).toContainText('打开跟读模式后')

  // 跟读模式关着时，自动跟读开它没有意义（它要替你按的那个「继续」都不存在）
  await expect(window.getByTestId('auto-shadow-toggle')).toBeDisabled()
  // 状态行和两个按钮这时候都不该在
  await expect(window.getByTestId('shadow-state')).toHaveCount(0)
  await expect(window.getByTestId('shadow-continue')).toHaveCount(0)

  await shoot(window, 'col-1-shadow-off')
})

test('跟读模式开、正在播放：状态说在第几句，「继续」是次要按钮', async ({ window }) => {
  await openVideo(window)
  await window.getByTestId('shadow-toggle').click()
  await window.getByTestId('play-toggle').click()
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()

  await expect(window.getByTestId('shadow-state')).toContainText('正在读第 1 句')
  await expect(window.getByTestId('shadow-state')).toContainText('读完会停下等你')
  await expect(window.getByTestId('shadow-progress')).toHaveText('1 / 27')

  /*
    ⚠️ 这一条是「继续」那个按钮存在的全部意义：
    播放中它**不该**是最醒目的按钮——那时候"该你了"还没发生，
    一直画成主按钮等于把这个信号用废了。
  */
  await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'false')
  const playing = await bg(window, 'shadow-continue')
  expect(playing, '播放中「继续」就已经是实色主按钮了').not.toBe('rgb(18, 18, 18)')

  // 卡片本身还是白底
  await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'false')

  await shoot(window, 'col-2-shadow-playing')
})

test('停在句末且这句有录音：整张卡变色、「继续」变主按钮、回听那一行出现', async ({
  window,
}) => {
  await openVideo(window)

  // 给第 1 句预置一条录音，再重新加载一次让渲染层读到它
  const el = window.getByTestId('sentence').nth(0)
  const startMs = Number(await el.getAttribute('data-start-ms'))
  const endMs = Number(await el.getAttribute('data-end-ms'))
  const text = (await el.textContent())?.trim() ?? ''
  await window.evaluate(
    async (p) =>
      globalThis.window.api.saveRecording({
        videoId: 'UF8uR6Z6KLc',
        unitIndex: 0,
        durationMs: 1700,
        segSig: 'v6:500',
        ...p,
        bytes: new Uint8Array(p.bytes),
      } as unknown as Parameters<typeof globalThis.window.api.saveRecording>[0]),
    { bytes: toneWav(), text, startMs, endMs },
  )
  await openVideo(window)

  // 开录音，让第 1 行右端那个「录音开着」也出现
  // 设置页已经没有录音开关（v2.2）：直接改配置，进一次设置页让 store 把它读回来
  await window.evaluate(() => globalThis.window.api.setShadowConfig({ record: { enabled: true } }))
  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('record-settings')).toHaveAttribute('data-enabled', 'true')
  await window.getByTestId('settings-close').click()

  await window.getByTestId('shadow-toggle').click()

  /*
    先留一张"播放中"的：那时**麦是关的**（§6.2 只在跟读停顿期间开麦），
    所以录音标记写的是「● 录音开着」。下面停在句末之后麦才打开，
    标记换成「🔴 正在录」——两者是两个不同的真实状态，不是同一个状态的两种画法。

    这一张只截图不断言：标记要等麦克风真的起来，而那取决于跑测试的机器
    有没有麦。把它写成断言会让这条用例看机器脸色（文字本身由
    tests/unit/record-badge.test.ts 钉住）。
  */
  await window.getByTestId('play-toggle').click()
  await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()

  /*
    等开关的 0.15s 过渡落定再截图。

    ⚠️ 顺带把"开着的开关**看起来**真的是开着"钉死在这儿：
    data-on=true 而轨道还是灰的、圆点还在左边，是这种自画控件最典型的
    假绿——属性全对，用户看到的是一个关着的开关。
  */
  await expect
    .poll(() =>
      window
        .getByTestId('shadow-toggle')
        .evaluate((el) => {
          const track = el.querySelector('.switch-track')!
          const knob = el.querySelector('.switch-knob')!
          return `${getComputedStyle(track).backgroundColor}|${getComputedStyle(knob).left}`
        }),
    )
    .toBe('rgb(18, 18, 18)|14px')

  // 再给麦克风一点时间从「准备中」走到「录音开着」（没有麦的机器上就空着）
  await window.waitForTimeout(2_000)
  await shoot(window, 'col-3b-record-badge-playing')

  await el.click()
  const seek = window.getByTestId('seek')
  const step = Number((await seek.getAttribute('step')) ?? 1)
  await seek.fill(String(Math.max(0, Math.floor((endMs - 1200) / step) * step)))

  const card = window.locator('[data-testid="shadow-bar"][data-paused="true"]')
  await expect(card).toBeVisible({ timeout: 20_000 })

  await expect(window.getByTestId('shadow-state')).toContainText('读完了')
  await expect(window.getByTestId('shadow-state')).toContainText('空格')

  /*
    「该你了」这个信号是**整张卡**的底色换成浅蓝 + 强调色边框。
    只断言属性的话，CSS 没生效照样绿（M1 那条换人分隔线就是这么假绿的）。
  */
  // 用 poll 而不是读一次：底色有 0.15s 的过渡，读一次会抓到过渡中间的值
  await unhover(window) // BACKLOG #54
  await expect
    .poll(
      () =>
        card.evaluate((e) => {
          const s = getComputedStyle(e)
          return `${s.backgroundColor}|${s.borderTopColor}`
        }),
      { message: '停在句末时卡片没有换成浅蓝底 + 强调色边框' },
    )
    .toBe('rgb(244, 244, 244)|rgb(18, 18, 18)')

  // 这时候「继续」才是实色主按钮
  await expect(window.getByTestId('shadow-continue')).toHaveAttribute('data-primary', 'true')
  expect(await bg(window, 'shadow-continue')).toBe('rgb(18, 18, 18)')

  // 第 4 行：回听
  await expect(window.getByTestId('record-review-row')).toBeVisible()
  for (const id of ['record-listen', 'record-compare', 'record-redo']) {
    await expect(window.getByTestId(id)).toBeVisible()
  }
  /*
    第 1 行右端那个录音标记**这一条不验**：它要等麦克风真的起来
    （vadStatus 不再是 unavailable），而那取决于跑测试的机器有没有麦、
    起得多快——截图里能看到「🔴 正在录」，但把它写成断言会让这条
    几何用例变成一条看机器脸色的用例。
    标记本身由 tests/dev/vad.spec.ts（真麦克风那一层）和 recording.spec
    的"空间已满"分支盯着，这里不重复。
  */

  await shoot(window, 'col-3-paused-with-recording')
})

test('字幕信息行一行放得下，详细信息在「更多…」浮层里', async ({ window }) => {
  await openVideo(window)

  const summary = window.getByTestId('transcript-summary')
  await expect(summary).toContainText('27 句')
  await expect(summary).toContainText('自动字幕 (ASR)')

  /*
    ⚠️ **一行放得下**是这次把徽章收进浮层的全部理由：460px 宽的字幕列里
    原先那一排会折成两三行，把真正要看的全文挤下去。

    要同时验两件事，少一件这条就是空的：
      · 没折行——**只量横向溢出是不够的**，允许换行时内容会乖乖折下去，
        scrollWidth 永远不超 clientWidth，断言恒真（第一版就是这么写的，
        把 flex-wrap 加回去它照样绿）；
      · 没横向溢出——不然"一行"是靠把内容顶出可视区换来的。
  */
  const head = await window.getByTestId('transcript-head').evaluate((el) => {
    /*
      "在同一行" = 每个子元素的竖直范围都和第一个重叠。
      不能比 top：这一行是 align-items: center，三个子元素高度不同，
      同一行上它们的 top 本来就各不相同（第一版比 top 得到 3 行，全是假的）。
    */
    const rects = [...el.children].map((k) => k.getBoundingClientRect())
    const first = rects[0]
    const sameRow = rects.every((r) => r.top < first.bottom && r.bottom > first.top)
    return { sameRow, overflow: el.scrollWidth - el.clientWidth }
  })
  expect(head.sameRow, '字幕信息行折行了，会把全文挤下去').toBe(true)
  expect(head.overflow, '字幕信息行横向溢出了').toBeLessThanOrEqual(1)

  // 搬进浮层的五项一个都不能少
  await openTranscriptInfo(window)
  await expect(window.getByTestId('unit-count')).toHaveText('27 句')
  await expect(window.getByTestId('cue-count')).toHaveText('38 条')
  await expect(window.getByTestId('caption-source')).toHaveText('自动字幕 (ASR)')
  await expect(window.getByTestId('word-timings')).toHaveText('含词级时间')
  await expect(window.getByTestId('punctuated')).toHaveText('已补标点')
  await expect(window.getByTestId('repunctuate')).toBeVisible()

  /*
    ⚠️ 浮层**不许贴死在字幕列的右边缘**，也不许溢出到列外面。
    第一版写的是 right: 0，而那一层的定位参照是信息行的 padding box、
    它的右边就是列边——浮层整条边贴在窗口边上，看起来像被裁掉了一条。
  */
  const geom = await window.evaluate(() => {
    const pop = document.querySelector('[data-testid="transcript-info"]')!.getBoundingClientRect()
    const col = document.querySelector('[data-testid="transcript-col"]')!.getBoundingClientRect()
    return { gapRight: col.right - pop.right, gapLeft: pop.left - col.left }
  })
  expect(geom.gapRight, '浮层贴到了字幕列的右边缘').toBeGreaterThanOrEqual(8)
  expect(geom.gapLeft, '浮层溢出到了字幕列左边').toBeGreaterThanOrEqual(0)

  await shoot(window, 'col-4-info-popover')

  // 点外面就收起来
  await window.getByTestId('url-input').click()
  await expect(window.getByTestId('transcript-info')).toHaveCount(0)
})

test('字幕遮盖是两个分段控件，选「不遮盖」时比例那一组置灰', async ({ window }) => {
  await openVideo(window)

  await expect(window.getByTestId('mask-mode-none')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('mask-ratio-50')).toBeDisabled()
  await expect(window.getByTestId('mask-ratio-100')).toBeDisabled()

  await window.getByTestId('mask-mode-all').click()
  await expect(window.getByTestId('mask-mode-all')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('mask-ratio-100')).toBeEnabled()
})

/**
 * 「读自本地库」是**条件显示**的：只有这一次加载真的走了缓存那条路才有。
 * col-4 那张截图里没有它，是因为那是第一次加载（现抓的），不是漏了。
 */
test('从本地缓存加载时，浮层里多一条「读自本地库」', async ({ window }) => {
  await openVideo(window)
  // 第一次是现抓的：这时候没有这一条
  await openTranscriptInfo(window)
  await expect(window.getByTestId('from-cache')).toHaveCount(0)
  await window.keyboard.press('Escape')

  // 第二次走缓存
  await openVideo(window)
  await openTranscriptInfo(window)
  await expect(window.getByTestId('from-cache')).toBeVisible()
  await expect(window.getByTestId('from-cache')).toHaveText('读自本地库')

  await shoot(window, 'col-5-info-popover-cached')
})

/**
 * 还没加载视频时的右列（交接包 01 号状态）。
 *
 * v2-M5 第 4 步漏了这个：那时三样东西都写成 `{videoId && ...}`，于是没视频时
 * 整条字幕列是一片空白——用户看不出这一列是干什么的，也看不出
 * "加载之后会有什么"。这一组钉住"空着的时候也要说话"。
 */
test('没加载视频时，右列三段各自有空状态', async ({ window }) => {
  // 跟读卡片：两个开关都在、都点不动，外加一句说明
  const card = window.getByTestId('shadow-bar')
  await expect(card).toBeVisible()
  await expect(card).toHaveAttribute('data-has-units', 'false')
  await expect(window.getByTestId('shadow-toggle')).toBeDisabled()
  await expect(window.getByTestId('auto-shadow-toggle')).toBeDisabled()
  await expect(window.getByTestId('shadow-off-hint')).toHaveText('加载视频后可以开启跟读。')
  // 整张卡压暗
  expect(
    await card.evaluate((el) => Number(getComputedStyle(el).opacity)),
    '没视频时跟读卡片没有压暗',
  ).toBeLessThan(1)

  // 字幕遮盖：看得见，但点不动
  await expect(window.getByTestId('mask-bar')).toBeVisible()
  await expect(window.getByTestId('mask-mode-all')).toBeDisabled()
  await expect(window.getByTestId('mask-ratio-100')).toBeDisabled()

  // 字幕区：正中两行字
  const empty = window.getByTestId('transcript-empty')
  await expect(empty).toBeVisible()
  await expect(empty).toContainText('字幕会显示在这里')
  await expect(empty).toContainText('每句一段。点句子从这句重播，划选文字可以查词。')

  // 字幕信息行这时候**不该**出现：一条字幕都没有，没什么可报的
  await expect(window.getByTestId('transcript-summary')).toHaveCount(0)
  await expect(window.getByTestId('transcript-more')).toHaveCount(0)

  await shoot(window, 'col-6-empty-state')
})

test('加载视频之后空状态让位给真内容', async ({ window }) => {
  await expect(window.getByTestId('transcript-empty')).toBeVisible()
  await openVideo(window)
  await expect(window.getByTestId('transcript-empty')).toHaveCount(0)
  await expect(window.getByTestId('transcript-summary')).toBeVisible()
  await expect(window.getByTestId('shadow-toggle')).toBeEnabled()
  await expect(window.getByTestId('mask-mode-all')).toBeEnabled()
})
