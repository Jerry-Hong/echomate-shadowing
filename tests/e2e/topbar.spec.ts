import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { insertBulkVocab } from '../fixtures/bulk-vocab'
import { SCREENSHOT_DIR, test, expect, selectFirstWord, shoot, writeDb } from './fixtures'

/**
 * 顶栏（v2-M5 §7.1 第 1 条 / §7.3）。
 *
 * 这一组盯的是**隐藏原生标题栏之后多出来的那几条约束**——它们一条都不会
 * 在别的用例里暴露出来，坏掉的表现全是"看起来好好的，但是……"：
 *
 * | 坏掉的东西 | 用户看到的 | 哪条用例抓它 |
 * |---|---|---|
 * | 顶栏少了 `-webkit-app-region: drag` | 窗口**彻底拖不动** | 「顶栏空白处是拖动区域」 |
 * | 某个控件少了 `no-drag` | 那个按钮**点不动**，不报错 | 「顶栏里每个可点的东西都 no-drag」 |
 * | 左边没给红黄绿留位置 | 按钮**压在 EchoMate 上** | 「左上角给红黄绿留出了位置」 |
 *
 * ⚠️ **"拖一下窗口真的会动"这件事，自动化测不到。**
 * 拖动是 AppKit 在浏览器进程那一侧处理的：渲染进程把 draggable region 报上去，
 * 真实的 mouse-down 落在那片区域时由系统接管。Playwright 的点击是 CDP 合成的
 * 输入事件，直接送进渲染进程，绕过了 AppKit——所以合成拖拽**永远**不会让
 * 窗口移动，哪怕 CSS 完全正确。这里能验的是"CSS 规则真的落在了那些元素上"，
 * 加上"那些控件仍然点得动"；**真的拖得动窗口**这件事只能人手试。
 *
 * 同理，红黄绿按钮本身也不在截图里（AppKit 画在网页之外），
 * 它们和顶栏对不对齐只能人眼看，见 electron/main/index.ts 的
 * trafficLightPosition 注释。
 */

/** 读一个元素身上最终生效的 -webkit-app-region */
const appRegion = (page: import('@playwright/test').Page, testId: string) =>
  page.getByTestId(testId).evaluate(
    (el) =>
      getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() ||
      // 有的 Chromium 版本只在驼峰属性上暴露它
      (getComputedStyle(el) as unknown as Record<string, string>).webkitAppRegion ||
      '',
  )

test('顶栏空白处是拖动区域（没有它窗口彻底拖不动）', async ({ window }) => {
  expect(await appRegion(window, 'topbar')).toBe('drag')
})

test('顶栏里每个可点的东西都是 no-drag（否则它们点不动）', async ({ window }) => {
  for (const id of [
    'tab-play',
    'tab-vocab',
    'tab-review',
    'study-toggle',
    'study-goal-open',
    'checkin-open',
    'settings-open',
  ]) {
    expect(await appRegion(window, id), `${id} 落在拖动区域里，点不动`).toBe('no-drag')
  }
})

/**
 * 上面那条验的是"CSS 写对了"。这条验的是**真的还能点**——
 * 两条都要：app-region 只是已知的一种挡路方式，顶栏改布局时
 * 还可能被别的东西盖住（z-index、浮层、透明的兜底层）。
 */
test('顶栏里的标签、计时器、打卡、设置都点得动', async ({ window }) => {
  await window.getByTestId('tab-vocab').click()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'vocab')

  await window.getByTestId('tab-play').click()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')

  // 计时器：开表 → 停表，两下都要有反应
  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'true')
  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'false')

  // 今日目标浮层：它画在顶栏里，最容易被 drag 区域吃掉的就是它
  await window.getByTestId('study-goal-open').click()
  await expect(window.getByTestId('study-goal-pop')).toBeVisible()
  await window.keyboard.press('Escape')

  // 打卡浮层（v2.1-M6-2）：同样画在顶栏里，同样会被 drag 区域吃掉
  await window.getByTestId('checkin-open').click()
  await expect(window.getByTestId('checkin-panel')).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(window.getByTestId('checkin-panel')).toHaveCount(0)

  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('settings-panel')).toBeVisible()
})

/**
 * 左上角 84px 的空白是给 macOS 红黄绿按钮的。
 *
 * 那三个按钮是原生的、画在网页内容之外，**截图和 DOM 里都看不到它们**，
 * 所以这里只能从反面验：品牌字必须退到按钮簇右边。
 * 按钮簇从 x=19 排到约 x=72（trafficLightPosition + 三个 12px 按钮和间距），
 * 要求品牌字左边界 ≥ 80——留几 px 余量，不卡在 72 那个边上。
 */
test('左上角给红黄绿留出了位置，品牌字不会被压住', async ({ window }) => {
  const brand = await window.getByTestId('app-brand').boundingBox()
  expect(brand).not.toBeNull()
  expect(
    brand!.x,
    `EchoMate 的左边界在 ${Math.round(brand!.x)}px，红黄绿按钮会压在它上面`,
  ).toBeGreaterThanOrEqual(80)

  // 顶栏本身是 52px 高、钉在最上面——按钮的竖直位置是按这个高度配的
  const bar = await window.getByTestId('topbar').boundingBox()
  expect(bar!.y).toBe(0)
  expect(bar!.height).toBe(52)
})

/**
 * 复习角标（§7.1 第 5 条）。
 *
 * 这里只验**冷启动就有数**这一件事：角标和数据 M7 就有了，
 * 缺的是"应用一起来就读一次"——在补上那一行之前，停在播放页时
 * summary.due 一直是 0，角标根本不出现（vocab.spec 那条是先去了
 * 生词本页、load() 被那一页触发过，所以它一直是绿的，抓不到这个缺口）。
 */
/**
 * 留档截图：设计稿的基准宽度 1440，顶栏单独来一张特写。
 *
 * 断言只能验到"图真的生成了"——顶栏长得对不对是人看的（M5 每一步都要
 * 拿截图对着 design_handoff_main_screen/screenshots 核）。
 * 这张图里**没有红黄绿**，原因见文件头。
 */
test('顶栏的样子（留档截图）', async ({ window, app }) => {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setSize(1440, 900)
  })
  await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=UF8uR6Z6KLc')
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  await window.getByTestId('study-toggle').click()
  await expect(window.getByTestId('study-timer')).toHaveAttribute('data-running', 'true')

  const full = await shoot(window, 'topbar-page-1440')
  expect(existsSync(full)).toBe(true)

  // 顶栏特写：整宽 × 顶上 60px，放大了看品牌字 / 分段控件 / 计时器 / 设置
  const zoom = join(SCREENSHOT_DIR, 'topbar-zoom.png')
  await window.screenshot({ path: zoom, clip: { x: 0, y: 0, width: 1440, height: 60 } })
  expect(existsSync(zoom)).toBe(true)
})

test('冷启动停在播放页，复习角标也有数（不用先去生词本）', async ({ window }) => {
  // 收藏一个词。**全程待在播放页**——不碰生词本、不碰复习页，
  // 也就没有任何一处会替我们调 vocab 的 load()
  await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=UF8uR6Z6KLc')
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  await selectFirstWord(window)
  await window.getByTestId('lookup-trigger').click()
  await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')
  await window.getByTestId('lookup-save').click()
  await expect(window.getByTestId('lookup-save')).toHaveAttribute('data-saved', 'true')

  // 重新加载 = 一次冷启动：库里已经有一条到期的，界面从零开始
  await window.reload()
  await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')
  await expect(
    window.getByTestId('tab-due-count'),
    '冷启动停在播放页时复习角标是空的——没有人在应用起来时读一次 summary',
  ).toHaveText('1')
})

/* ───────────────── 1100px 实测（v2.1-M6-2，TDD §9.4） ───────────────── */

type Page = import('@playwright/test').Page

/** 本地今天，`YYYY-MM-DD`。自己按本地年月日拼，不 import 被测代码（理由同 study.spec 的 todayHere） */
function todayHere(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 顶栏在当前宽度下的几何检查（§9.4 断言 1~4）。返回不满足的那几条的说明，空数组 = 全过。
 *
 * 1. 品牌字右边 → tabs 左边、tabs 右边 → **右槽第一个子元素**左边，间距都 ≥ 10px；
 * 2. 右槽子元素按 x 排序两两不相交；最后一个的右边 ≤ 顶栏右边 − 16px padding；
 * 3. 打卡 / 设置 / 开始学习三个按钮里的字**只排了一行**：数文字节点 `Range.getClientRects()` 的行顶
 *    （按钮高度会被 padding 影响，直接比高度不稳；"不重叠但字换行了"这里抓）；
 * 4. `document` 无横向溢出。
 *
 * 只认右槽**在流里**的子元素：浮层（打卡面板、目标浮层）是 absolute，挂在子元素里面，不算。
 */
async function topbarProblems(page: Page): Promise<{ core: string[]; overflow: number }> {
  return page.evaluate(() => {
    const MIN_GAP = 10
    const PAD_RIGHT = 16
    const problems: string[] = []
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    const r = (el: Element) => el.getBoundingClientRect()

    const bar = r(q('topbar')!)
    const brand = r(q('app-brand')!)
    const tabs = r(q('tabs')!)
    const kids = [...document.querySelector('.topbar-right')!.children]
      .filter((el) => getComputedStyle(el).position !== 'absolute' && r(el).width > 0)
      .map((el) => ({ el, box: r(el) }))
      .sort((a, b) => a.box.left - b.box.left)

    const name = (el: Element) => el.getAttribute('data-testid') ?? el.className
    // 1
    if (tabs.left - brand.right < MIN_GAP)
      problems.push(`1 品牌字→tabs 只剩 ${(tabs.left - brand.right).toFixed(1)}px`)
    if (kids[0].box.left - tabs.right < MIN_GAP)
      problems.push(`1 tabs→${name(kids[0].el)} 只剩 ${(kids[0].box.left - tabs.right).toFixed(1)}px`)
    // 2
    for (let i = 1; i < kids.length; i++) {
      if (kids[i].box.left < kids[i - 1].box.right - 0.5)
        problems.push(`2 ${name(kids[i - 1].el)} 和 ${name(kids[i].el)} 相交`)
    }
    const last = kids[kids.length - 1].box
    if (last.right > bar.right - PAD_RIGHT + 0.5)
      problems.push(`2 右槽最后一个超出 ${(last.right - (bar.right - PAD_RIGHT)).toFixed(1)}px`)
    // 3
    for (const id of ['checkin-open', 'settings-open', 'study-toggle']) {
      const el = q(id)
      if (!el) {
        problems.push(`3 找不到 ${id}`)
        continue
      }
      const tops: number[] = []
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent?.trim()) continue
        const range = document.createRange()
        range.selectNodeContents(n)
        for (const rect of range.getClientRects()) if (rect.width > 0) tops.push(rect.top)
      }
      tops.sort((a, b) => a - b)
      let lines = tops.length > 0 ? 1 : 0
      for (let i = 1; i < tops.length; i++) if (tops[i] - tops[i - 1] > 4) lines++
      if (lines !== 1) problems.push(`3 ${id} 的字排了 ${lines} 行`)
    }
    return {
      core: problems,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })
}

/** 把窗口设成 w × h，等渲染进程的 innerWidth 真的落到 w（布局按新宽度落定） */
async function resizeTo(app: import('@playwright/test').ElectronApplication, page: Page, w: number, h = 820) {
  await app.evaluate(({ BrowserWindow }, [ww, hh]) => BrowserWindow.getAllWindows()[0].setSize(ww, hh), [w, h])
  await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 5_000 }).toBe(w)
  // 再等一帧：innerWidth 先变，布局在下一帧才落
  await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))))
}

/**
 * §9.4「1100px 实测」：先把顶栏内容撑到最宽，逐页 × 设置开关 6 种状态，
 * 在应用自己报的最小宽度下做断言 1~4，再往下扫出**临界宽度**（断言 1/2/3 第一次失败前的最窄宽度）。
 *
 * 和 study.spec「最小窗口宽度下，计时器和 tab 标签不相交」的区别：那条只看计时器和「复习」之间，
 * 这条看右槽里每一个子元素、字有没有换行、以及浮层在不在视口里——加「打卡」按钮之后右槽里多了一个东西。
 */
test('最窄窗口下顶栏不重叠、不换行，并量出临界宽度', async ({ window, app, userDataDir }) => {
  test.setTimeout(240_000)

  // ── 撑到最宽：10:05:30、目标 45 分钟且已达成、暂停中（按钮是更宽的「开始学习」）、复习角标 4 位数 ──
  await window.evaluate(() => globalThis.window.api.setStudyGoal(45 * 60_000))
  await window.evaluate(
    (day) => globalThis.window.api.addStudy([{ day, ms: 10 * 3_600_000 + 5 * 60_000 + 30_000 }]),
    todayHere(),
  )
  writeDb(userDataDir, (db) => insertBulkVocab(db, { count: 1200 }))
  await window.reload()
  await expect(window.getByTestId('study-elapsed')).toHaveText('10:05:30')
  await expect(window.getByTestId('study-goal')).toHaveText('/ 45 分钟 已达成')
  await expect(window.getByTestId('study-toggle')).toHaveText('开始学习')
  await expect(window.getByTestId('tab-due-count')).toHaveText('1200')

  // 播放页要"已加载视频"那个样子
  await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=UF8uR6Z6KLc')
  await window.getByTestId('load-button').click()
  await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

  const [declaredW, declaredH] = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getMinimumSize(),
  )
  expect(declaredW).toBeGreaterThan(0)

  /*
    基线那次（M6-2 加按钮之前）这里是"按钮在才点"，量出 855px；加按钮之后改成必须在。
    几何断言（topbarProblems）两次一字不差，见 TDD §9.6 M6-2。
  */
  await expect(window.getByTestId('checkin-open')).toBeVisible()

  /** 切到某个状态：tab → 设置开 / 关 → 打卡打开（每次切 tab 都会因"点外面"关掉打卡浮层，所以最后再开） */
  const enter = async (tab: 'play' | 'vocab' | 'review', settingsOpen: boolean) => {
    await window.getByTestId(`tab-${tab}`).click()
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', tab)
    if (tab === 'vocab')
      await expect(window.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
    if (tab === 'review')
      await expect(window.locator('[data-testid="review-page"][data-status="ready"]')).toBeVisible()
    const settings = window.getByTestId('settings-open')
    if ((await settings.getAttribute('data-open')) !== String(settingsOpen)) await settings.click()
    await expect(settings).toHaveAttribute('data-open', String(settingsOpen))
    const btn = window.getByTestId('checkin-open')
    if ((await btn.getAttribute('data-open')) !== 'true') await btn.click()
    await expect(btn).toHaveAttribute('data-open', 'true')
    await expect(window.getByTestId('checkin-panel')).toBeVisible()
  }

  const states = (['play', 'vocab', 'review'] as const).flatMap((tab) =>
    [false, true].map((settingsOpen) => ({ tab, settingsOpen })),
  )

  // ── 在声明的最小宽度下：断言 1~4 ──
  await resizeTo(app, window, declaredW)
  for (const s of states) {
    await enter(s.tab, s.settingsOpen)
    const p = await topbarProblems(window)
    expect(p.core, `${declaredW}px / ${s.tab} / 设置${s.settingsOpen ? '开' : '关'}`).toEqual([])
    expect(p.overflow, `${declaredW}px / ${s.tab} 出现横向溢出`).toBeLessThanOrEqual(1)
  }

  // ── 断言 5：浮层整框在视口里（最矮 750 时也成立） ──
  {
    await resizeTo(app, window, declaredW, declaredH)
    await enter('play', false)
    const box = await window.getByTestId('checkin-panel').evaluate((el) => {
      const b = el.getBoundingClientRect()
      return {
        left: b.left,
        right: b.right,
        bottom: b.bottom,
        vw: globalThis.window.innerWidth,
        vh: globalThis.window.innerHeight,
      }
    })
    expect(box.left, '打卡浮层左边出了视口').toBeGreaterThanOrEqual(0)
    expect(box.right, '打卡浮层右边出了视口').toBeLessThanOrEqual(box.vw)
    expect(box.bottom, `打卡浮层底边 ${box.bottom} 出了视口（${box.vh}）`).toBeLessThanOrEqual(box.vh)
  }

  // ── 量临界宽度：临时放开最小尺寸（只影响这个测试实例），每状态从声明宽度往下扫 ──
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(600, 700))
  const FLOOR = 600
  const passesAt = async (w: number) => {
    await resizeTo(app, window, w)
    return (await topbarProblems(window)).core.length === 0
  }
  const perState: string[] = []
  let critical = FLOOR
  for (const s of states) {
    await resizeTo(app, window, declaredW)
    await enter(s.tab, s.settingsOpen)
    let w = declaredW
    // 粗扫：每次 −10px，找到第一个失败的宽度
    while (w - 10 >= FLOOR && (await passesAt(w - 10))) w -= 10
    let crit = w
    if (w - 10 >= FLOOR) {
      // 细找：在 (w−10, w) 之间逐像素
      for (let x = w - 1; x > w - 10; x--) {
        if (await passesAt(x)) crit = x
        else break
      }
    }
    // 再窄 1px 时先坏的是哪一条，一起记下来（看临界点卡在哪儿）
    let why = ''
    if (crit > FLOOR) {
      await resizeTo(app, window, crit - 1)
      why = `（${crit - 1}px：${(await topbarProblems(window)).core.join('；')}）`
    }
    perState.push(`${s.tab}/设置${s.settingsOpen ? '开' : '关'}=${crit === FLOOR ? `≤${FLOOR}` : crit}${why}`)
    critical = Math.max(critical, crit)
  }
  await app.evaluate(
    ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setMinimumSize(w, h),
    [declaredW, declaredH],
  )

  const summary = `临界宽度 ${critical}px（声明 minWidth ${declaredW}）：${perState.join('，')}`
  test.info().annotations.push({ type: '1100 实测', description: summary })
  console.log(`[1100 实测] ${summary}`)
  expect(critical, summary).toBeLessThanOrEqual(declaredW)
})
