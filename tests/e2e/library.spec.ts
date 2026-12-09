import type { Locator, Page } from '@playwright/test'
import {
  expect,
  expectNoFocusRing,
  expectReadFromCache,
  expectVisibleFocusRing,
  readDb,
  selectFirstWord,
  shoot,
  test,
  unhover,
} from './fixtures'

/**
 * 视频库侧栏的端到端（v2-M2 §4A.5）。
 *
 * 全部离线：字幕、播放器、LLM、词典都是替身，视频库本身是纯本地查询。
 * `videos:list` / `videos:remove` 的 IPC 契约在 videos.spec.ts。
 *
 * ⚠️ 这一组的断言刻意**不数元素个数**。M1 有过一次假绿：换人分隔线的用例
 * 只数了元素，而那条线因为 `<span>` 是行内元素、`height` 根本不生效，
 * 真机上完全看不见。所以这里凡是"能不能看见 / 高亮生不生效 / 有没有真的截断"
 * 一律去量真实的可见性和计算样式。
 */

const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'
const URL_B = 'https://www.youtube.com/watch?v=NQSjGEYAbJE'

/** 从 URL 栏加载一个视频，等到字幕就绪 */
async function loadFromUrlBar(page: Page, url: string): Promise<void> {
  await page.getByTestId('url-input').fill(url)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

/** 侧栏里某个视频的那一项 */
function item(page: Page, videoId: string): Locator {
  return page.locator(`[data-testid="library-item"][data-video-id="${videoId}"]`)
}

/**
 * 一组合法的 11 位 YouTube id，用来把侧栏塞到需要滚动。
 * 字幕走的是同一份替身，id 不同就是不同的视频。
 */
const VIDEO_IDS = [
  'UF8uR6Z6KLc',
  'NQSjGEYAbJE',
  'aaaaaaaaaaa',
  'bbbbbbbbbbb',
  'ccccccccccc',
  'ddddddddddd',
  'eeeeeeeeeee',
  'fffffffffff',
  'ggggggggggg',
  'hhhhhhhhhhh',
  'iiiiiiiiiii',
  'jjjjjjjjjjj',
  'kkkkkkkkkkk',
  'lllllllllll',
  'mmmmmmmmmmm',
  'nnnnnnnnnnn',
]

/** 库里现在有几个视频。只看界面的话，"删了但列表没刷新"和"没删"长得一样 */
function videoCount(userDataDir: string): number {
  return readDb(
    userDataDir,
    (db) => (db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }).c,
  )
}

/** 界面上**看得见的**列表顺序 */
async function shownOrder(page: Page): Promise<string[]> {
  return page.getByTestId('library-item').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-video-id') ?? ''),
  )
}

test('视频库只在播放页显示，切到生词本和复习页都看不见', async ({ window }) => {
  const library = window.getByTestId('video-library')
  await expect(library).toBeVisible()

  await window.getByTestId('tab-vocab').click()
  // 播放页是 hidden 不是卸载，侧栏仍然在 DOM 里——只数元素的话这条会假绿
  await expect(library).toHaveCount(1)
  await expect(library).not.toBeVisible()

  await window.getByTestId('tab-review').click()
  await expect(library).not.toBeVisible()

  await window.getByTestId('tab-play').click()
  await expect(library).toBeVisible()
})

test('还没加载过视频时，侧栏给出下一步该做什么', async ({ window }) => {
  const empty = window.getByTestId('library-empty')
  await expect(empty).toBeVisible()
  await expect(empty).toContainText('粘贴一个 YouTube 链接')
  // 空态下「删除所选」是死的，点不出一个"要删 0 个吗"
  await expect(window.getByTestId('library-remove')).toBeDisabled()
})

test('加载过的视频出现在侧栏，标题、时长、最后打开日期都真的显示出来', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)

  const row = item(window, 'UF8uR6Z6KLc')
  await expect(row).toBeVisible()
  await expect(row.getByTestId('library-open')).toHaveText('FIXTURE UF8uR6Z6KLc')
  // 真的是时长和日期，不是空元素或占位符
  await expect(row.getByTestId('library-duration')).toHaveText(/^\d+:\d{2}$/)
  await expect(row.getByTestId('library-opened')).toHaveText(/^\d{4}-\d{2}-\d{2}$/)

  await expect(window.getByTestId('library-empty')).toHaveCount(0)

  const shot = await shoot(window, 'library-sidebar')
  expect(shot).toBeTruthy()
})

/**
 * 顺序按**首次缓存时间**倒序（2026-10-09 改，§4A.1）：
 * 新加进来的在最上面，老的原地不动。
 */
test('新加载的视频出现在最上面，老的位置不动', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)
  expect(await shownOrder(window)).toEqual(['UF8uR6Z6KLc'])

  await loadFromUrlBar(window, URL_B)
  expect(await shownOrder(window)).toEqual(['NQSjGEYAbJE', 'UF8uR6Z6KLc'])
})

/**
 * **点击不改变顺序。**
 *
 * 原设计按最后打开时间排，真机用下来不行：点一个视频它就蹿到第一行，
 * 列表在眼皮底下重排，下次想点旁边那个得重新找。
 *
 * 这条刻意点**中间**那一个：点第一个的话，"顶上去"和"没动"产生的顺序一模一样，
 * 用例会在两种实现下都绿。
 */
test('点击列表里的视频不改变顺序', async ({ window }) => {
  for (const id of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee']) {
    await loadFromUrlBar(window, `https://www.youtube.com/watch?v=${id}`)
  }

  const before = await shownOrder(window)
  expect(before).toEqual([
    'eeeeeeeeeee',
    'ddddddddddd',
    'ccccccccccc',
    'bbbbbbbbbbb',
    'aaaaaaaaaaa',
  ])

  // 点中间那个（第 3 行）
  await item(window, 'ccccccccccc').getByTestId('library-open').click()
  await expect(
    window.locator('[data-testid="player-status"][data-video-id="ccccccccccc"]'),
  ).toBeVisible()
  // v2-M5：「读自本地库」搬进了「更多…」浮层（§7.1 第 7 条），点开验完再收起来
  await expectReadFromCache(window)

  // 顺序和点击前**完全相同**
  expect(await shownOrder(window)).toEqual(before)
  // 高亮跟着走了，所以"界面没刷新"这种假绿也排除了
  await expect(item(window, 'ccccccccccc')).toHaveAttribute('data-current', 'true')

  // 再点最底下那个，顺序还是不动
  await item(window, 'aaaaaaaaaaa').getByTestId('library-open').click()
  await expect(item(window, 'aaaaaaaaaaa')).toHaveAttribute('data-current', 'true')
  expect(await shownOrder(window)).toEqual(before)
})

test('点标题从本地库加载，不重新抓字幕', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)
  await loadFromUrlBar(window, URL_B)

  await item(window, 'UF8uR6Z6KLc').getByTestId('library-open').click()

  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  await expect(
    window.locator('[data-testid="player-status"][data-video-id="UF8uR6Z6KLc"]'),
  ).toBeVisible()
  // 「读自本地库」徽章 = 走的是缓存那条路，一次网络都没打
  // v2-M5：它搬进了「更多…」浮层（§7.1 第 7 条），点开验完再收起来
  await expectReadFromCache(window)
  // URL 栏也跟着变了，用户看得出现在放的是哪一个
  await expect(window.getByTestId('url-input')).toHaveValue(URL_A)
})

test('点勾选框只勾选，不会顺手把视频加载起来', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)
  await loadFromUrlBar(window, URL_B)

  // 现在放的是 B。勾 A 的勾选框，播放的仍然必须是 B
  const check = item(window, 'UF8uR6Z6KLc').getByTestId('library-check')
  await check.click()

  await expect(check).toBeChecked()
  // 只断言"勾上了"等于没验"不加载"——这三条才是重点
  await expect(
    window.locator('[data-testid="player-status"][data-video-id="NQSjGEYAbJE"]'),
  ).toBeVisible()
  await expect(window.getByTestId('url-input')).toHaveValue(URL_B)
  await expect(window.getByTestId('library-remove')).toBeEnabled()
})

/**
 * 高亮用的强调色，写死在这里是故意的：它要能抓到"CSS 没生效"。
 * 换主题时这个值要跟着改（v2-M5 从 #58a6ff 改成 #2f6fb8，v2.2 报纸式排版改成墨色 #121212），
 * 改成读 CSS 变量就等于用实现验实现，那条断言永远不会红。
 */
const ACCENT_STRONG = 'rgb(18, 18, 18)'

test('正在播的那一个在侧栏里高亮，而且高亮在视觉上真的生效', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)
  await loadFromUrlBar(window, URL_B)

  const current = item(window, 'NQSjGEYAbJE')
  const other = item(window, 'UF8uR6Z6KLc')
  await expect(current).toHaveAttribute('data-current', 'true')
  await expect(other).toHaveAttribute('data-current', 'false')

  /**
   * 属性对了不等于用户看得见。M1 那条换人分隔线就是属性全对、
   * CSS 在行内元素上不生效、测试却绿着。所以这里去量计算样式。
   */
  const style = (loc: Locator) =>
    loc.evaluate((el) => {
      const s = getComputedStyle(el)
      return { border: s.borderLeftColor, bg: s.backgroundColor }
    })

  // 读颜色前先清 hover（BACKLOG #54）：列表项自己有 :hover 样式
  await unhover(window)
  const hot = await style(current)
  const cold = await style(other)

  /*
    v2.2 起高亮换了表达方式：全应用的文字都是墨色，标题没法再靠"变色"区分，
    改成**左边一条墨色竖线 + 浅灰底**。
    所以这里量的是左边线的颜色和底色，不再是四边描边色和标题色。
  */
  expect(hot.border).not.toBe(cold.border)
  expect(hot.bg).not.toBe(cold.bg)
  expect(hot.border).toBe(ACCENT_STRONG)
  expect(hot.bg).toBe('rgb(244, 244, 244)') // --accent-soft #f4f4f4

  // 换视频之后高亮要跟着走，不是钉在第一次那个上
  await other.getByTestId('library-open').click()
  await expect(other).toHaveAttribute('data-current', 'true')
  await expect(current).toHaveAttribute('data-current', 'false')
  expect((await style(other)).border).toBe(ACCENT_STRONG)
})

/**
 * 标题过长省略。
 *
 * 这条必须用一个**真的放不下**的标题：`text-overflow: ellipsis` 在没溢出的
 * 元素上什么都不做，而默认替身标题（`FIXTURE <id>`）在 220px 的侧栏里绰绰有余。
 * 用默认标题写这条断言会绿，但验到的只是"CSS 属性写上了"。
 */
test.describe('标题过长', () => {
  const LONG_TITLE =
    'How to Learn English by Shadowing — A Very Long Video Title That Definitely Does Not Fit In A 220px Sidebar'

  test.use({ fixtureTitle: LONG_TITLE })

  test('侧栏里省略显示，悬停能看到完整标题', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)

    const title = item(window, 'UF8uR6Z6KLc').getByTestId('library-open')
    await expect(title).toBeVisible()

    const measured = await title.evaluate((el) => {
      const s = getComputedStyle(el)
      return {
        overflowing: el.scrollWidth > el.clientWidth,
        textOverflow: s.textOverflow,
        whiteSpace: s.whiteSpace,
        overflowX: s.overflowX,
      }
    })

    // 真的放不下（否则下面三条都是空话）
    expect(measured.overflowing).toBe(true)
    expect(measured.textOverflow).toBe('ellipsis')
    expect(measured.whiteSpace).toBe('nowrap')
    expect(measured.overflowX).toBe('hidden')

    // **没有原生 title**：它的延迟由系统决定（1~2 秒）、网页改不了，
    // 而且会和自定义提示一前一后叠出两层。悬停提示由下面那组用例覆盖。
    await expect(title).not.toHaveAttribute('title', /./)
    // 读屏仍然拿得到完整标题——按钮的文本内容本身就是它，
    // 截断只发生在 CSS 的显示层面，不改变 accessible name
    await expect(title).toHaveAccessibleName(LONG_TITLE)

    // 侧栏没有被这个长标题撑爆，整页也没有横向滚动
    const noHScroll = await window.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    )
    expect(noHScroll).toBe(true)
  })

  /**
   * 自定义悬停提示。换掉原生 `title` 的两个理由都在这组用例里钉着：
   * **够快**（原生的延迟由系统决定，实测 1~2 秒）、**不被裁切**
   * （侧栏是 overflow 滚动容器，画在里面的提示一超出侧栏宽度就没了，
   * 而它存在的理由正是"比侧栏宽"）。
   */
  test('悬停 1 秒内弹出完整标题，而且没有被侧栏裁掉', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)

    const title = item(window, 'UF8uR6Z6KLc').getByTestId('library-open')
    const tip = window.getByTestId('library-tip')

    // 还没悬停时不该有
    await expect(tip).toHaveCount(0)

    await title.hover()
    // 1000ms 是上限，实现里是 300ms。超了就说明又退回"等半天才出来"
    await expect(tip).toBeVisible({ timeout: 1000 })
    await expect(tip).toHaveText(LONG_TITLE)

    const tipBox = (await tip.boundingBox())!
    const titleBox = (await title.boundingBox())!
    const sidebarBox = (await window.getByTestId('video-library').boundingBox())!

    // 没被裁切：比侧栏里标题能显示的宽度宽——这正是原生做法做不到的那一点
    expect(tipBox.width).toBeGreaterThan(titleBox.width)
    // 而且真的伸到了侧栏外面去（右边界越过了侧栏右边界）
    expect(tipBox.x + tipBox.width).toBeGreaterThan(sidebarBox.x + sidebarBox.width)

    // 完整落在视口里，不用滚动
    const inView = await window.evaluate(() => ({
      w: document.documentElement.clientWidth,
      h: document.documentElement.clientHeight,
    }))
    expect(tipBox.x).toBeGreaterThanOrEqual(0)
    expect(tipBox.y).toBeGreaterThanOrEqual(0)
    expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(inView.w)
    expect(tipBox.y + tipBox.height).toBeLessThanOrEqual(inView.h)
  })

  test('鼠标移开立刻消失', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)

    const title = item(window, 'UF8uR6Z6KLc').getByTestId('library-open')
    const tip = window.getByTestId('library-tip')

    await title.hover()
    await expect(tip).toBeVisible({ timeout: 1000 })

    await window.getByTestId('url-input').hover()
    // "立刻"——不给它一秒钟的余量，拖着不走和原生 title 一样烦
    await expect(tip).toHaveCount(0, { timeout: 300 })
  })
})

/**
 * 标题放得下时**不弹提示**：框里是用户正在读的同一行字，
 * 什么都没多给，却把下面两三行挡住了。
 */
test('标题没被截断时不弹悬停提示', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)

  const title = item(window, 'UF8uR6Z6KLc').getByTestId('library-open')
  // 前提：这个标题确实放得下（否则这条用例什么都没验）
  const overflowing = await title.evaluate((el) => el.scrollWidth > el.clientWidth)
  expect(overflowing).toBe(false)

  await title.hover()
  await window.waitForTimeout(800)
  await expect(window.getByTestId('library-tip')).toHaveCount(0)
})

test.describe('删除', () => {
  /**
   * 确认框是**模态弹窗**：居中、全屏遮罩、不用滚动就看得到。
   *
   * 这条用例刻意先把侧栏塞满、再滚到最上面。早先那一版把确认框画在
   * 侧栏列表的最底下，列表一长，用户点完「删除所选」界面上毫无反应——
   * 得一路拉到底才发现它在那儿等着。列表不滚动的话，这个 bug 复现不出来。
   */
  test('弹窗居中显示，列表很长也不用滚动就看得到', async ({ window }) => {
    // 塞够条目，让侧栏列表真的需要滚动
    for (const id of VIDEO_IDS) {
      await loadFromUrlBar(window, `https://www.youtube.com/watch?v=${id}`)
    }

    /*
      v2-M5 第 3 步起，滚动的是**列表**不是整个侧栏：视频库成了三列里的
      左列，头部那一行（视频库 / 删除所选 / 收起）钉住不动，只有列表滚。
      验的东西没变——"条目多到要滚"——换的只是问谁要 scrollHeight。
    */
    const list = window.getByTestId('library-list')
    const scrollable = await list.evaluate((el) => el.scrollHeight > el.clientHeight)
    expect(scrollable, '列表没有溢出，这条用例验不到"要拉到底才看得见"').toBe(true)

    // 滚回最上面，并勾上第一项
    await list.evaluate((el) => el.scrollTo({ top: 0 }))
    await list.getByTestId('library-check').first().click()
    await window.getByTestId('library-remove').click()

    const dialog = window.getByTestId('library-confirm')
    await expect(dialog).toBeVisible()

    // 不滚动就完整落在视口里
    const box = (await dialog.boundingBox())!
    const view = await window.evaluate(() => ({
      w: document.documentElement.clientWidth,
      h: document.documentElement.clientHeight,
      scrollY: globalThis.window.scrollY,
    }))
    // 真的"不需要任何滚动"：页面本身也还停在顶上
    expect(view.scrollY).toBe(0)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(view.w)
    expect(box.y + box.height).toBeLessThanOrEqual(view.h)

    // 大致居中（允许 ±40px，别把这条写成像素级的样式快照）
    expect(Math.abs(box.x + box.width / 2 - view.w / 2)).toBeLessThan(40)
    expect(Math.abs(box.y + box.height / 2 - view.h / 2)).toBeLessThan(40)

    const shot = await shoot(window, 'library-confirm-modal')
    expect(shot).toBeTruthy()
  })

  test('打开时焦点在「取消」上，回车不会误删', async ({ window, userDataDir }) => {
    await loadFromUrlBar(window, URL_A)
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()

    await expect(window.getByTestId('library-confirm-cancel')).toBeFocused()
    // 而且看得出来（M7-5c，BACKLOG #76）：鼠标点开的，:focus-visible 不亮，F4 在这里红
    await expectVisibleFocusRing(window.getByTestId('library-confirm-cancel'))
    await expectNoFocusRing(window.getByTestId('library-confirm-ok'))

    // 习惯性地回车一下 —— 必须是取消，不是删除
    await window.keyboard.press('Enter')
    await expect(window.getByTestId('library-confirm')).toHaveCount(0)
    await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
    expect(videoCount(userDataDir)).toBe(1)
  })

  test('按 Esc 取消，什么都不删', async ({ window, userDataDir }) => {
    await loadFromUrlBar(window, URL_A)
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()
    await expect(window.getByTestId('library-confirm')).toBeVisible()

    await window.keyboard.press('Escape')

    await expect(window.getByTestId('library-confirm')).toHaveCount(0)
    await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
    expect(videoCount(userDataDir)).toBe(1)
  })

  test('点遮罩空白处取消，什么都不删', async ({ window, userDataDir }) => {
    await loadFromUrlBar(window, URL_A)
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()

    const dialog = window.getByTestId('library-confirm')
    await expect(dialog).toBeVisible()

    // 点左上角：那里一定是遮罩，不是弹窗（弹窗居中）
    await window.getByTestId('library-confirm-backdrop').click({ position: { x: 10, y: 10 } })

    await expect(dialog).toHaveCount(0)
    await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
    expect(videoCount(userDataDir)).toBe(1)
  })

  /**
   * 遮罩盖住整页，背后点不动。
   *
   * 没有它的话，用户可以在确认框开着的时候点别的视频、甚至点「加载」——
   * 然后在一个已经变了的上下文里按下「删除」。
   */
  test('弹窗开着时点不到背后的页面', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await loadFromUrlBar(window, URL_B)

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()
    await expect(window.getByTestId('library-confirm')).toBeVisible()

    // 背后那个「加载」按钮的位置上，真正接到点击的是遮罩
    const target = (await window.getByTestId('load-button').boundingBox())!
    const hit = await window.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y)
        return el?.closest('[data-testid="library-confirm-backdrop"]') !== null
      },
      { x: target.x + target.width / 2, y: target.y + target.height / 2 },
    )
    expect(hit).toBe(true)

    // 播放的仍然是 B，没有因为误触而换掉
    await expect(
      window.locator('[data-testid="player-status"][data-video-id="NQSjGEYAbJE"]'),
    ).toBeVisible()
  })

  test('点「删除所选」弹 app 内确认框；取消之后什么都没删', async ({ window, userDataDir }) => {
    await loadFromUrlBar(window, URL_A)
    await loadFromUrlBar(window, URL_B)

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()

    const dialog = window.getByTestId('library-confirm')
    await expect(dialog).toBeVisible()
    await expect(window.getByTestId('library-confirm-text')).toContainText('1 个视频')

    await window.getByTestId('library-confirm-cancel').click()
    await expect(dialog).toHaveCount(0)

    // 界面上还在
    await expect(item(window, 'UF8uR6Z6KLc')).toBeVisible()
    // 库里也还在。只看界面的话，"删了但列表没刷新"和"没删"长得一模一样
    const left = readDb(
      userDataDir,
      (db) => (db.prepare('SELECT COUNT(*) c FROM videos').get() as { c: number }).c,
    )
    expect(left).toBe(2)
  })

  test('确认之后条目从侧栏消失，库里也真的没了', async ({ window, userDataDir }) => {
    await loadFromUrlBar(window, URL_A)
    await loadFromUrlBar(window, URL_B)

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()
    await window.getByTestId('library-confirm-ok').click()

    await expect(item(window, 'UF8uR6Z6KLc')).toHaveCount(0)
    await expect(item(window, 'NQSjGEYAbJE')).toBeVisible()

    const rows = readDb(
      userDataDir,
      (db) => db.prepare('SELECT video_id FROM videos').all() as Array<{ video_id: string }>,
    )
    expect(rows.map((r) => r.video_id)).toEqual(['NQSjGEYAbJE'])

    // 勾选被清掉了，不会留着一个指向已删视频的幽灵
    await expect(window.getByTestId('library-remove')).toBeDisabled()
  })

  test('一次勾两个，两个一起删掉', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await loadFromUrlBar(window, URL_B)

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await item(window, 'NQSjGEYAbJE').getByTestId('library-check').click()
    await expect(window.getByTestId('library-remove')).toContainText('(2)')

    await window.getByTestId('library-remove').click()
    await expect(window.getByTestId('library-confirm-text')).toContainText('2 个视频')
    await window.getByTestId('library-confirm-ok').click()

    await expect(window.getByTestId('library-empty')).toBeVisible()
  })

  test('有关联生词时，确认框说出具体条数', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)

    // 收藏一个生词，让它挂在这个视频上
    const term = await selectFirstWord(window)
    expect(term).not.toBe('')
    await window.getByTestId('lookup-trigger').click()
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    await window.getByTestId('lookup-close').click()

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()

    const note = window.getByTestId('library-confirm-vocab')
    await expect(note).toBeVisible()
    // 数字必须是对的。报个 0 比不报更糟——它存在的理由就是让用户知道牵涉多少条
    await expect(note).toContainText('1 条')
    await expect(note).toContainText('生词保留')

    // 删完生词还在
    await window.getByTestId('library-confirm-ok').click()
    await window.getByTestId('tab-vocab').click()
    await expect(window.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
    await expect(window.locator(`[data-testid="vocab-item"][data-term="${term}"]`)).toBeVisible()
  })

  /**
   * **2026-10-09 真机 bug 的回归用例。**
   *
   * `vocab_items.video_id` 是指向 `videos.id` 的外键，删视频时
   * `ON DELETE SET NULL` 把它抹成 NULL；重新加载同一个视频会拿到新的 id，
   * 外键永远对不上了。于是"删过一次再加回来"的视频，确认框里的条数
   * 永远是 0、整句提示根本不出现——而这个场景正是删除功能自己造出来的。
   *
   * 真机上就是这么掉的（Paperclip 的 5 条生词外键全 NULL）。
   * 上面那条「有关联生词时」用例覆盖不到它：那里的视频从没被删过。
   */
  test('删过一次又重新加载的视频，关联生词条数仍然对', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)

    const term = await selectFirstWord(window)
    await window.getByTestId('lookup-trigger').click()
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
    await window.getByTestId('lookup-save').click()
    await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')
    await window.getByTestId('lookup-close').click()

    // 第一次删掉
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()
    await expect(window.getByTestId('library-confirm-vocab')).toContainText('1 条')
    await window.getByTestId('library-confirm-ok').click()
    await expect(item(window, 'UF8uR6Z6KLc')).toHaveCount(0)

    // 再加载回来——新的 videos.id，而那条生词的外键还停在 NULL
    await loadFromUrlBar(window, URL_A)
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()

    const note = window.getByTestId('library-confirm-vocab')
    await expect(note).toBeVisible()
    await expect(note).toContainText('1 条')
    expect(term).not.toBe('')
  })

  test('没有关联生词时不显示那句提示', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()

    await expect(window.getByTestId('library-confirm')).toBeVisible()
    await expect(window.getByTestId('library-confirm-vocab')).toHaveCount(0)
  })

  test('删掉正在播的那个视频 → 停播、清空页面、回到「等待链接」', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await expect(window.getByTestId('controls')).toBeVisible()

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()
    await window.getByTestId('library-confirm-ok').click()

    // 状态真的回到等待链接，而不只是播放器被拆了
    await expect(window.getByTestId('status-label')).toHaveText('等待链接')
    await expect(window.locator('[data-testid="player-status"][data-video-id=""]')).toBeVisible()
    await expect(window.getByTestId('player-stage').getByText('粘贴链接后在这里播放')).toBeVisible()
    /*
      控制条**退回禁用态**，不再是整个收掉（v2-M5 收尾，交接包 §5）——
      和下面跟读卡片、字幕区的处理同一个口径。所以验的是"它真的回到了
      没视频的样子"：标记为空、按钮点不动、时间归零。
      只验 data-empty 不够：那只是个属性，真正拦住点击的是 disabled。
    */
    await expect(window.getByTestId('controls')).toHaveAttribute('data-empty', 'true')
    await expect(window.getByTestId('play-toggle')).toBeDisabled()
    await expect(window.getByTestId('seek')).toBeDisabled()
    await expect(window.getByTestId('time-current')).toHaveText('0:00')
    await expect(window.getByTestId('time-duration')).toHaveText('0:00')
    /*
      跟读卡片和字幕区**退回空状态**，不再是整个消失（v2-M5 §7.1 的
      01 号状态：没视频时右列也要说话）。所以这里验的不是"有没有这个元素"，
      而是**里面一点残留都没有**——那才是这条用例真正要钉的东西：
      删掉正在播的视频之后，不能还留着上一个视频的句子或跟读状态。
    */
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-has-units', 'false')
    await expect(window.getByTestId('shadow-toggle')).toHaveAttribute('data-on', 'false')
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'idle')
    await expect(window.getByTestId('transcript-empty')).toBeVisible()
    await expect(window.getByTestId('sentence'), '上一个视频的句子还留在全文里').toHaveCount(0)
    // URL 栏清空，不留一个指向已删视频的链接
    await expect(window.getByTestId('url-input')).toHaveValue('')
    await expect(window.getByTestId('library-empty')).toBeVisible()
  })

  test('删的不是正在播的那个时，播放一点都不受影响', async ({ window }) => {
    await loadFromUrlBar(window, URL_A)
    await loadFromUrlBar(window, URL_B)

    await item(window, 'UF8uR6Z6KLc').getByTestId('library-check').click()
    await window.getByTestId('library-remove').click()
    await window.getByTestId('library-confirm-ok').click()

    await expect(
      window.locator('[data-testid="player-status"][data-video-id="NQSjGEYAbJE"]'),
    ).toBeVisible()
    await expect(window.getByTestId('controls')).toBeVisible()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await expect(window.getByTestId('url-input')).toHaveValue(URL_B)
  })
})

/**
 * 跟读中从侧栏换视频。
 *
 * 换视频这件事**只有一条路**（PlayPage 的 `openVideo`），跟读 / 麦克风的重置
 * 全由它里面的 `load()` 负责。这条用例钉的就是"列表这条路没有绕开它"——
 * 绕开了的话，表现是上一个视频的跟读位置残留到新视频上，而界面上
 * 只看得出"跟读怎么停在一个莫名其妙的地方"。
 *
 * 自动跟读（真实麦克风）那一层在 tests/dev/vad.spec.ts。
 */
test('跟读模式开着时从侧栏换视频，跟读状态按换视频重置', async ({ window }) => {
  await loadFromUrlBar(window, URL_A)
  await loadFromUrlBar(window, URL_B)

  await window.getByTestId('shadow-toggle').click()
  const bar = window.getByTestId('shadow-bar')
  await expect(bar).toHaveAttribute('data-mode', 'true')

  // 往后点一句，制造一个"非零的跟读位置"，这样重置才看得出来
  await window.getByTestId('sentence').nth(3).click()
  await expect(bar).toHaveAttribute('data-index', '3')
  await expect(bar).toHaveAttribute('data-sticky', '3')

  await item(window, 'UF8uR6Z6KLc').getByTestId('library-open').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  // 跟读模式保持开着（换个视频接着练），但位置按新视频重新定位
  await expect(bar).toHaveAttribute('data-mode', 'true')
  await expect(bar).toHaveAttribute('data-paused', 'false')
  await expect(bar).toHaveAttribute('data-sticky', '')
  await expect(bar).toHaveAttribute('data-index', '0')
  // 全文真的换成新视频了
  await expect(
    window.locator('[data-testid="player-status"][data-video-id="UF8uR6Z6KLc"]'),
  ).toBeVisible()
})
