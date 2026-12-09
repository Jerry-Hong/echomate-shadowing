import type { Page } from '@playwright/test'
import { test, expect, shoot } from './fixtures'

/**
 * 播放页的三列布局、提示条区域、视频库收起（v2-M5 §7.1 第 1 / 4 条、§7.3）。
 *
 * 这一组盯的是**几何**，所以断言写的是真实像素，不是"有没有这个 class"：
 * class 对了而布局塌了（高度为 0、列宽被挤掉、提示条浮在字幕上面）是
 * 这一步最可能出的错，而 class 断言一条都抓不到。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 把窗口设成某个宽度，并等渲染侧真的按新宽度布局完 */
async function resize(
  page: Page,
  app: import('@playwright/test').ElectronApplication,
  width: number,
  height = 880,
) {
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
  await page.getByTestId('url-input').fill(URL)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

test.describe('三列', () => {
  test('视频库 220 / 中列占剩下的 / 字幕列 460，三列等高、不留缝', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)

    const body = await box(window, 'play-body')
    const lib = await box(window, 'video-library')
    const main = await box(window, 'play-main')
    const col = await box(window, 'transcript-col')

    // 固定宽度的两列。+1 是那条 1px 分隔边框
    expect(lib.width).toBeGreaterThanOrEqual(220)
    expect(lib.width).toBeLessThanOrEqual(221)
    expect(col.width).toBeGreaterThanOrEqual(460)
    expect(col.width).toBeLessThanOrEqual(461)

    // 中列吃掉剩下的全部宽度
    expect(Math.round(lib.width + main.width + col.width)).toBe(Math.round(body.width))

    // 三列**等高**而且顶边对齐：有一列塌成内容高的话，整页会露出一块 --bg
    for (const [name, b] of [
      ['视频库', lib],
      ['中列', main],
      ['字幕列', col],
    ] as const) {
      expect(Math.round(b.y), `${name}的顶边没对齐`).toBe(Math.round(body.y))
      expect(Math.round(b.height), `${name}的高度和三列区不一致`).toBe(Math.round(body.height))
    }

    // 列与列之间不留间隙（紧挨着，差值就是那条 1px 线）
    expect(Math.abs(main.x - (lib.x + lib.width))).toBeLessThanOrEqual(1)
    expect(Math.abs(col.x - (main.x + main.width))).toBeLessThanOrEqual(1)
  })

  test('窗口拉宽时字幕列仍然是 460，多出来的宽度全给中列', async ({ window, app }) => {
    await resize(window, app, 1300)
    await openVideo(window)
    const narrowMain = await box(window, 'play-main')
    const narrowCol = await box(window, 'transcript-col')

    await resize(window, app, 1600)
    const wideMain = await box(window, 'play-main')
    const wideCol = await box(window, 'transcript-col')

    expect(Math.round(wideCol.width)).toBe(Math.round(narrowCol.width))
    expect(Math.round(wideMain.width - narrowMain.width)).toBe(300)
  })

  /**
   * 字幕的滚动发生在**字幕列里面**，整个文档一动不动。
   * 文档一滚，顶栏就会从原生红黄绿按钮底下溜走（它们钉死在窗口左上角）。
   */
  test('滚字幕不会把整个页面滚起来（顶栏钉得住）', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)

    await window.getByTestId('transcript-body').evaluate((el) => el.scrollTo({ top: 400 }))
    await expect
      .poll(() => window.getByTestId('transcript-body').evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0)

    const docScroll = await window.evaluate(() => ({
      y: globalThis.window.scrollY,
      overflow: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    }))
    expect(docScroll.y).toBe(0)
    expect(docScroll.overflow, '整个文档出现了纵向滚动，顶栏会被滚走').toBeLessThanOrEqual(1)

    const bar = await box(window, 'topbar')
    expect(bar.y).toBe(0)
  })
})

test.describe('提示条区域', () => {
  /*
    把四个上限档位换成 KB 级（和 recording.spec 同一个办法），再种 3 条
    20KB 的录音：启动时占用就已经超过 500MB 那一档（这里是 20KB），
    提示条一进来就在。直接写 maxBytes: 100_000 是不行的——
    它会被吸附到最近的真实档位（100MB），怎么种都满不了。
  */
  test.use({
    recordMaxBytes: '4096,20480,40960,0',
    seedRecordings: { files: 3, bytesEach: 20_000 },
  })

  test('提示条横跨全宽、把三列往下推，而不是浮在上面', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)

    const notice = window.getByTestId('record-limit-notice')
    await expect(notice).toBeVisible()

    const bar = await box(window, 'topbar')
    const notices = await box(window, 'notices')
    const body = await box(window, 'play-body')

    // 横跨全宽
    expect(Math.round(notices.width)).toBe(1440)
    // 紧贴顶栏下沿
    expect(Math.round(notices.y)).toBe(Math.round(bar.y + bar.height))
    /*
      **把三列往下推**：三列的顶边正好接在提示条下沿。
      浮层的话这个等式不成立——三列会仍然贴着顶栏，被提示条盖住一截。
    */
    expect(notices.height).toBeGreaterThan(0)
    expect(Math.round(body.y), '三列没有被提示条推下去，说明它是浮在上面的').toBe(
      Math.round(notices.y + notices.height),
    )
  })

  /**
   * v2.2 去掉了"达到今日目标"的全宽横幅（进度环变绿就是反馈）。
   * 原来这里验的是两条提示的先后；现在验的是**达成目标时提示条区域不会多出一条**。
   */
  test('达到今日目标时不再多一条提示：提示条区域只有录音已满那一条', async ({ window, app }) => {
    await resize(window, app, 1440)
    await expect(window.getByTestId('record-limit-notice')).toBeVisible()

    // 2 秒的目标 + 开表 → 很快就达成。等的是真实时间，给够余量
    await window.evaluate(() => globalThis.window.api.setStudyGoal(2_000))
    await window.reload()
    await expect(window.getByTestId('record-limit-notice')).toBeVisible({ timeout: 20_000 })
    const before = await box(window, 'notices')

    await window.getByTestId('today-open').click()
    await window.getByTestId('study-toggle').click()
    await expect(window.locator('[data-testid="study-timer"][data-reached="true"]')).toBeVisible({
      timeout: 20_000,
    })
    await window.keyboard.press('Escape')

    await expect(window.getByTestId('study-reminder')).toHaveCount(0)
    expect(await window.getByTestId('notices').evaluate((el) => el.children.length)).toBe(1)
    expect((await box(window, 'notices')).height, '达成目标把提示条区域撑高了').toBe(before.height)
  })
})

test.describe('视频库收起', () => {
  test('手动收起：变成 48px 窄条，而且存得住（重启还是收着的）', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)

    const open = await box(window, 'video-library')
    expect(open.width).toBeGreaterThanOrEqual(220)

    await window.getByTestId('library-collapse').click()
    const rail = window.locator('[data-testid="video-library"][data-collapsed="true"]')
    await expect(rail).toBeVisible()
    expect(Math.round((await rail.boundingBox())!.width)).toBe(48)

    /*
      列表整个不渲染，不是 CSS 藏起来——藏起来的话 48px 的窄条里
      仍然挂着一堆 data-testid，用例会命中用户根本点不到的按钮。
    */
    await expect(window.getByTestId('library-list')).toHaveCount(0)
    await expect(window.getByTestId('library-remove')).toHaveCount(0)

    // 重启之后还是收着的
    await window.reload()
    await expect(
      window.locator('[data-testid="video-library"][data-collapsed="true"]'),
      '手动收起没有存住',
    ).toBeVisible()

    // 再展开，同样存得住
    await window.getByTestId('library-expand').click()
    await expect(window.locator('[data-testid="video-library"][data-collapsed="false"]')).toBeVisible()
    await window.reload()
    await expect(window.locator('[data-testid="video-library"][data-collapsed="false"]')).toBeVisible()
  })

  test('窗口窄到 1280 以下自动收成窄条，拉宽回来自动展开', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)
    await expect(window.locator('[data-testid="video-library"][data-collapsed="false"]')).toBeVisible()

    await resize(window, app, 1200)
    const rail = window.locator('[data-testid="video-library"][data-collapsed="true"]')
    await expect(rail).toBeVisible()
    await expect(rail).toHaveAttribute('data-auto', 'true')

    await resize(window, app, 1440)
    await expect(window.locator('[data-testid="video-library"][data-collapsed="false"]')).toBeVisible()
  })

  /**
   * ⚠️ 这一条是"自动"和"手动"分家的全部意义（§7.3）。
   *
   * 自动收起要是也落库，把窗口拖窄一次就等于替用户改掉了他的偏好：
   * 再拖宽回来视频库还是收着的，而他从没点过收起。
   */
  test('自动收起不落库：窄过一次再拉宽，视频库照样是展开的', async ({ window, app }) => {
    await resize(window, app, 1440)
    await openVideo(window)

    // 窄窗口下自动收起
    await resize(window, app, 1150)
    await expect(window.locator('[data-testid="video-library"][data-collapsed="true"]')).toBeVisible()

    // 在窄窗口下重启——存库的那个值要是被自动收起改过，这里就会是收着的
    await window.reload()
    await resize(window, app, 1440)
    await expect(
      window.locator('[data-testid="video-library"][data-collapsed="false"]'),
      '自动收起被存进库里了：拖窄一次就改掉了用户的偏好',
    ).toBeVisible()
  })

  test('窄窗口下临时展开：浮在中列上面，点外面收回去，也不落库', async ({ window, app }) => {
    await resize(window, app, 1150)
    await openVideo(window)
    await window.getByTestId('library-expand').click()

    const lib = window.locator('[data-testid="video-library"][data-floating="true"]')
    await expect(lib).toBeVisible()

    // 真的浮着：它压在中列上面，而中列的左边界没有被推开
    const libBox = (await lib.boundingBox())!
    const main = await box(window, 'play-main')
    const gutter = await box(window, 'library-gutter')
    expect(Math.round(gutter.width), '没留窄条的位置，开关浮层会让中列左右跳').toBe(48)
    expect(libBox.width).toBeGreaterThanOrEqual(220)
    expect(libBox.x + libBox.width, '视频库没有压在中列上面，说明它还在布局流里').toBeGreaterThan(
      main.x,
    )

    /*
      点外面收回去。点**链接框**而不是视频区：浮层压着中列的左边一截，
      点那块地方会被浮层自己接走（Playwright 会判成"元素被遮挡"一直重试）。
      链接框的中心在浮层右边，是一次真正落在外面的点击。
    */
    await window.getByTestId('url-input').click()
    await expect(window.locator('[data-testid="video-library"][data-collapsed="true"]')).toBeVisible()

    // 临时展开也不落库：拉宽之后仍然是展开的（库里那个值从没被改过）
    await resize(window, app, 1440)
    await expect(window.locator('[data-testid="video-library"][data-collapsed="false"]')).toBeVisible()
  })
})

/** 留档截图：1100 / 1280 两个宽度 × 展开 / 收起 */
test('四个宽度状态的留档截图', async ({ window, app }) => {
  await resize(window, app, 1280)
  await openVideo(window)
  await shoot(window, 'layout-1280-open')

  await window.getByTestId('library-collapse').click()
  await expect(window.locator('[data-testid="video-library"][data-collapsed="true"]')).toBeVisible()
  await shoot(window, 'layout-1280-collapsed')

  await window.getByTestId('library-expand').click()
  await resize(window, app, 1100)
  // 1100 < 1280：这里本来就是自动收起的窄条
  await expect(window.locator('[data-testid="video-library"][data-collapsed="true"]')).toBeVisible()
  await shoot(window, 'layout-1100-rail')

  await window.getByTestId('library-expand').click()
  await expect(window.locator('[data-testid="video-library"][data-floating="true"]')).toBeVisible()
  await shoot(window, 'layout-1100-floating')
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

  test('在它允许的最矮处，播放页的视频没有被挤小、中列也不出滚动条', async ({ window, app }) => {
    await openVideo(window)
    await window.getByTestId('shadow-toggle').click()

    const [, declared] = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getMinimumSize(),
    )

    // 先在一个宽松高度量一次"本来应该多大"
    await resize(window, app, 1280, 880)
    const roomy = await window
      .getByTestId('player-stage')
      .evaluate((el) => Math.round(el.getBoundingClientRect().height))

    await resize(window, app, 1280, declared)

    const tight = await window.getByTestId('player-stage').evaluate((el) => {
      const main = el.closest('.play-main') as HTMLElement
      return {
        stageH: Math.round(el.getBoundingClientRect().height),
        mainOverflow: main.scrollHeight - main.clientHeight,
      }
    })

    /*
      ⚠️ 这两条是**同一件事的两面**，都要：中列一旦装不下就出纵向滚动条，
      滚动条吃掉宽度，16:9 的视频跟着按比例变小。实测 680 时
      568×320 → 553×311。只验其中一条的话，另一种退化方式会漏过去。
    */
    expect(tight.mainOverflow, '中列在最矮高度下出现了纵向滚动条').toBe(0)
    expect(tight.stageH, `视频在最矮高度下被挤小了（${roomy} → ${tight.stageH}）`).toBe(roomy)

    // 播放条整条仍然在可视区里
    const controls = await box(window, 'controls')
    const vh = await window.evaluate(() => globalThis.innerHeight)
    expect(controls.y + controls.height, '播放条被挤出可视区').toBeLessThanOrEqual(vh)
  })
})
