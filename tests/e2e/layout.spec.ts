import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect, loadVideo, playToEndOf, shoot } from './fixtures'

/**
 * 播放视图的两栏布局、提示条区域、最小窗口（v2.2，设计稿 Shadow / Loading）。
 *
 * 原来是三列（视频库 220 / 中列 / 字幕列 460 固定）。v2.2 去掉了左侧常驻的视频库
 * （它搬到了首屏的「最近练过」，见 library.spec.ts），剩两栏：
 * 左边约三分之二是视频和它下面的控制，右边一栏字幕，上限 520px。
 *
 * 这一组盯的是**几何**，所以断言写的是真实像素，不是"有没有这个 class"：
 * class 对了而布局塌了（高度为 0、列宽被挤掉、提示条浮在字幕上面）是
 * 最可能出的错，而 class 断言一条都抓不到。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 把窗口设成某个尺寸，并等渲染侧真的按新宽度布局完 */
async function resize(page: Page, app: ElectronApplication, width: number, height = 880) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    BrowserWindow.getAllWindows()[0].setSize(w, h)
  }, [width, height])
  await expect.poll(() => page.evaluate(() => globalThis.window.innerWidth)).toBe(width)
}

const box = async (page: Page, testId: string) => {
  const b = await page.getByTestId(testId).boundingBox()
  expect(b, `${testId} 没有位置和尺寸`).not.toBeNull()
  return b!
}

async function openVideo(page: Page) {
  await loadVideo(page, URL)
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

test.describe('两栏', () => {
  test('左边是视频和控制，右边一栏字幕；字幕栏不超过 520，左栏拿走剩下的', async ({
    window,
    app,
  }) => {
    await resize(window, app, 1440, 960)
    await openVideo(window)

    const body = await box(window, 'play-body')
    const main = await box(window, 'play-main')
    const col = await box(window, 'transcript-col')
    const stage = await box(window, 'player-stage')

    // 字幕栏在右边，而且封顶 520
    expect(col.x).toBeGreaterThan(main.x + main.width - 1)
    expect(col.width).toBeLessThanOrEqual(520)
    expect(col.width).toBeGreaterThanOrEqual(400)
    // 左栏约三分之二：至少比字幕栏宽一半以上
    expect(main.width).toBeGreaterThan(col.width * 1.5)
    // 两栏加起来（连同字幕栏右边那 32px 留白）正好铺满
    expect(Math.round(main.width + col.width + 32)).toBe(Math.round(body.width))

    // 视频撑满左栏的内容宽度（左 48 / 右 32 的留白），16:9
    expect(Math.round(stage.x)).toBe(Math.round(main.x + 48))
    expect(Math.round(stage.width)).toBe(Math.round(main.width - 48 - 32))
    expect(Math.abs(stage.width / stage.height - 16 / 9)).toBeLessThan(0.02)

    // 左栏撑满高度；字幕栏顶上留了 28px，底边和左栏齐平
    expect(Math.round(main.y)).toBe(Math.round(body.y))
    expect(Math.round(main.height)).toBe(Math.round(body.height))
    expect(Math.round(col.y)).toBe(Math.round(body.y + 28))
    expect(Math.round(col.y + col.height)).toBe(Math.round(body.y + body.height))

    // 两栏之间是一条 1px 的竖细线（字幕栏的左边框）
    const line = await window
      .getByTestId('transcript-col')
      .evaluate((el) => getComputedStyle(el).borderLeftWidth)
    expect(line).toBe('1px')
  })

  /**
   * 设计稿的分法：左栏的伸展权重是字幕栏的 999 倍。所以窗口拉宽时
   * 字幕栏几乎不动（400 出头，永远不超过 520），多出来的宽度都给视频。
   */
  test('窗口拉宽时字幕栏几乎不变，多出来的宽度全给左栏', async ({ window, app }) => {
    await resize(window, app, 1300)
    await openVideo(window)
    const narrowMain = await box(window, 'play-main')
    const narrowCol = await box(window, 'transcript-col')

    await resize(window, app, 1600)
    const wideMain = await box(window, 'play-main')
    const wideCol = await box(window, 'transcript-col')

    expect(wideCol.width - narrowCol.width).toBeLessThan(2)
    expect(wideCol.width).toBeLessThanOrEqual(520)
    expect(Math.round(wideMain.width - narrowMain.width)).toBeGreaterThanOrEqual(299)
  })

  /**
   * 字幕的滚动发生在**字幕栏里面**，整个文档一动不动。
   * 文档一滚，顶栏就会从原生红黄绿按钮底下溜走（它们钉死在窗口左上角）；
   * 视频和跟读控制也会跟着滚出去——读到第 30 句时就按不到「继续」了。
   */
  test('滚字幕不会把整个页面滚起来（顶栏和视频都钉得住）', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)
    const stageBefore = await box(window, 'player-stage')

    await window.getByTestId('transcript-body').evaluate((el) => el.scrollTo({ top: 400 }))
    await expect
      .poll(() => window.getByTestId('transcript-body').evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0)

    const docScroll = await window.evaluate(() => ({
      y: globalThis.window.scrollY,
      overflow: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      body: (document.querySelector('[data-testid="app-body"]') as HTMLElement).scrollTop,
    }))
    expect(docScroll.y).toBe(0)
    expect(docScroll.overflow, '整个文档出现了纵向滚动，顶栏会被滚走').toBeLessThanOrEqual(1)
    expect(docScroll.body, '顶栏以下的整块被滚动了').toBe(0)

    const bar = await box(window, 'topbar')
    expect(bar.y).toBe(0)
    expect((await box(window, 'player-stage')).y).toBe(stageBefore.y)
  })
})

test.describe('顶栏下面没有全宽的提示条', () => {
  /*
    把四个上限档位换成 KB 级（和 recording.spec 同一个办法），再种 3 条
    20KB 的录音：启动时占用就已经超过 500MB 那一档（这里是 20KB）。
    直接写 maxBytes: 100_000 是不行的——它会被吸附到最近的真实档位（100MB），怎么种都满不了。

    录音空间满了以前是顶栏下面一条全宽的提示条；现在那条说明在跟读控制里（设计稿 Errors），
    只在用户按了录音之后出现。顶栏和正文之间什么都不再插进来。
  */
  test.use({
    recordMaxBytes: '4096,20480,40960,0',
    seedRecordings: { files: 3, bytesEach: 20_000 },
  })

  test('录音空间满着：正文紧贴顶栏；说明在跟读控制里、在布局流里，不是浮层', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)

    const bar = await box(window, 'topbar')
    const bodyBox = await box(window, 'app-body')
    expect(Math.round(bodyBox.y), '顶栏和正文之间多出了东西').toBe(Math.round(bar.y + bar.height))

    // 按了录音才说话
    await playToEndOf(window, 1)
    await window.getByTestId('record-toggle').click()
    await expect(window.getByTestId('record-full')).toBeVisible()

    const full = await box(window, 'record-full')
    const shadow = await box(window, 'shadow-bar')
    // 在跟读控制里面
    expect(full.y).toBeGreaterThanOrEqual(shadow.y)
    expect(full.y + full.height).toBeLessThanOrEqual(shadow.y + shadow.height + 0.5)
    /*
      **在布局流里**：排在上面那行提示的下面，不压着它；跟读控制的底边跟着它往下长。
      （它要的高度是视频让出来的——视频缩一点，跟读控制整块仍在可视区里。）
      浮层的话它会和提示重叠，跟读控制也不会因为它变高。
    */
    const hint = await box(window, 'shadow-hint')
    expect(full.height).toBeGreaterThan(60)
    expect(full.y).toBeGreaterThanOrEqual(hint.y + hint.height)
    expect(shadow.y + shadow.height).toBeLessThanOrEqual(await window.evaluate(() => globalThis.innerHeight))
    // 顶栏和正文的接缝没动
    expect(Math.round((await box(window, 'app-body')).y)).toBe(Math.round(bodyBox.y))
  })

  /**
   * v2.2 去掉了"达到今日目标"的全宽横幅（进度环变绿就是反馈）。
   */
  test('达到今日目标时不多出任何提示：正文的位置不动', async ({ window, app }) => {
    await resize(window, app, 1440)

    // 2 秒的目标 + 开表 → 很快就达成。等的是真实时间，给够余量
    await window.evaluate(() => globalThis.window.api.setStudyGoal(2_000))
    await window.reload()
    await expect(window.getByTestId('url-input')).toBeVisible({ timeout: 20_000 })
    const before = await box(window, 'app-body')

    await window.getByTestId('today-open').click()
    await window.getByTestId('study-toggle').click()
    await expect(window.locator('[data-testid="study-timer"][data-reached="true"]')).toBeVisible({
      timeout: 20_000,
    })
    await window.keyboard.press('Escape')

    await expect(window.getByTestId('study-reminder')).toHaveCount(0)
    expect((await box(window, 'app-body')).y, '达成目标把正文推下去了').toBe(before.y)
  })
})

test('三个宽度的留档截图', async ({ window, app }) => {
  await resize(window, app, 1440, 960)
  await openVideo(window)
  await shoot(window, 'layout-1440')

  await resize(window, app, 1280, 880)
  await shoot(window, 'layout-1280')

  await resize(window, app, 1100, 700)
  await shoot(window, 'layout-1100')
})

/**
 * 窗口最矮能缩到多少（BACKLOG #38）。
 *
 * 和 `study.spec` 那条 minWidth 用例同一个写法：**从应用自己问**
 * `getMinimumSize()`，不把 700 写死在断言里。写死的话，调小 minHeight 时
 * 红的会是"窗口能缩到比声明更矮"——报的原因是错的，而真正的问题
 * （那个高度下视频被挤小）压根没被量到。
 */
test.describe('最小窗口高度', () => {
  test('声明了 minHeight，而且真的钳得住', async ({ window, app }) => {
    const [, declared] = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getMinimumSize(),
    )
    expect(declared, 'BrowserWindow 没声明 minHeight，窗口能被拖到任意矮').toBeGreaterThan(0)

    // 按到比它更矮，让 Electron 自己钳回去——钳不住的话那个声明只是装饰
    const [, height] = await app.evaluate(({ BrowserWindow }, target) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.setSize(1280, target)
      return win.getSize()
    }, Math.max(120, declared - 200))
    expect(height, 'minHeight 声明了但没钳住').toBe(declared)
  })

  /**
   * 最小窗口（1100 宽 × 声明的最矮高度）下播放视图仍然可用：
   * 两栏还是两栏、不出横向滚动条，视频下面的跟读控制**整块都在可视区里**。
   *
   * 窗口矮到装不下时只有视频让高度（它在深色底上等比缩小），控制区一行都不许被挤出去——
   * 跟读时要按的键全在那儿。视频被压到比最矮高度还矮才轮到左栏出滚动条。
   */
  test('在它允许的最小处，两栏不折行、不横向滚动，跟读控制整块都在可视区里', async ({
    window,
    app,
  }) => {
    const [declaredW, declaredH] = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getMinimumSize(),
    )
    await resize(window, app, declaredW, declaredH)
    await openVideo(window)

    const main = await box(window, 'play-main')
    const col = await box(window, 'transcript-col')
    expect(col.x, '字幕栏在最小窗口下被挤到了下面').toBeGreaterThan(main.x + main.width - 1)
    expect(Math.round(col.y)).toBe(Math.round(main.y + 28))

    const overflow = await window.evaluate(() => {
      const el = document.querySelector('[data-testid="play-main"]') as HTMLElement
      return {
        docX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        mainX: el.scrollWidth - el.clientWidth,
        mainY: el.scrollHeight - el.clientHeight,
      }
    })
    expect(overflow.docX, '最小窗口下出现了横向滚动').toBeLessThanOrEqual(0)
    expect(overflow.mainX).toBeLessThanOrEqual(0)
    expect(overflow.mainY, '左栏在最小窗口下出现了纵向滚动条').toBeLessThanOrEqual(0)

    const stage = await box(window, 'player-stage')
    expect(stage.height, '视频被压得太矮了').toBeGreaterThanOrEqual(160)

    const controls = await box(window, 'shadow-bar')
    const vh = await window.evaluate(() => globalThis.innerHeight)
    expect(controls.y + controls.height, '跟读控制被挤出了可视区').toBeLessThanOrEqual(vh)
  })
})
