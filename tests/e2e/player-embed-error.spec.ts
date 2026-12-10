import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { expect, loadVideo, SCREENSHOT_DIR, test } from './fixtures'

/**
 * 「YouTube 不让在这里播」（错误 101 / 150）分清是谁不让，以及「登录 YouTube」。
 *
 * 2026-12 真机：网络被 YouTube 判成疑似机器人时，嵌入播放器同样报 150，
 * iframe 里画的是「Sign in to confirm you’re not a bot」。原来一律说成"作者禁止嵌入"，方向错了。
 * 现在播放器报 101 / 150 时，主进程先去 YouTube 的 iframe 里看有没有 accounts.google.com/ServiceLogin
 * 的链接（shared/youtube-embed.ts）。
 *
 * ## 怎么做到离线
 *
 * 跑在假播放器上，**一次真实请求都不发**：
 *   · 主进程的默认 session 里把 https 整个接管（`protocol.handle('https')`），
 *     YouTube 嵌入页、Google 登录页都换成本地写的几行 HTML；
 *   · 假播放器的画面本来就是一个真的 iframe，把它的地址换成 https://www.youtube.com/embed/…，
 *     主进程看到的就是"页面里有一个 YouTube 的 iframe"，诊断走的是产品里那条真路径；
 *   · 再用 `fake-error` 让假播放器报 150（和真实适配器之后走同一段代码）。
 *
 * 登录窗口是真开的（同一个默认 session，地址也被接管成本地页面）。它看不见：
 * 跑端到端之前要先 `npm run build && node scripts/hide-windows.mjs`，补丁把之后造出来的每个窗口的
 * show 都换成了空函数——下面也断言了它确实没显示。
 */

const VIDEO = 'UF8uR6Z6KLc'
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO}`
const EMBED = `https://www.youtube.com/embed/${VIDEO}?enablejsapi=1`

/** 要求登录时 YouTube 的 iframe 里大致长这样（真机抓到的结构，只留认得出来的那个链接） */
const SIGN_IN_PAGE = `<!doctype html><html lang="en"><body>
  <div>Sign in to confirm you’re not a bot</div><div>This helps protect our community</div>
  <a href="https://accounts.google.com/ServiceLogin?service=youtube&uilel=3&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2F">Sign in</a>
  <a href="https://support.google.com/youtube/answer/3037019">Learn more</a>
</body></html>`

/** 真正"作者禁止嵌入"时：只有去 YouTube 上看的链接，没有登录链接 */
const BLOCKED_PAGE = `<!doctype html><html lang="zh-CN"><body>
  <div>视频无法播放</div>
  <a href="https://www.youtube.com/watch?v=${VIDEO}">在 YouTube 上观看</a>
</body></html>`

const LOGIN_PAGE = '<!doctype html><title>fake google login</title><p>fake login</p>'
const YT_HOME = '<!doctype html><title>fake youtube</title><p>fake youtube home</p>'

/**
 * 接管默认 session 的 https：嵌入页给 `embed`，Google 登录页、youtube.com 首页给假的。
 * 别的 https 一律 404——离线测试本来就不该有别的 https 请求，有的话也不让它出去。
 */
async function fakeHttps(app: ElectronApplication, embed: string): Promise<void> {
  await app.evaluate(
    ({ session }, pages) => {
      const p = session.defaultSession.protocol
      if (p.isProtocolHandled('https')) p.unhandle('https')
      p.handle('https', (req) => {
        const u = new URL(req.url)
        const html = (body: string) =>
          new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        if (u.hostname === 'www.youtube.com' && u.pathname.startsWith('/embed/')) return html(pages.embed)
        if (u.hostname === 'accounts.google.com') return html(pages.login)
        if (u.hostname === 'www.youtube.com' && u.pathname === '/') return html(pages.home)
        return new Response('blocked in test', { status: 404 })
      })
    },
    { embed, login: LOGIN_PAGE, home: YT_HOME },
  )
}

/** 把假播放器的画面换成"YouTube 的嵌入页"，等它真的载进来 */
async function showEmbed(window: Page): Promise<void> {
  await window.getByTestId('fake-player-frame').evaluate((f, src) => {
    ;(f as HTMLIFrameElement).src = src
  }, EMBED)
  await expect.poll(() => window.frames().some((f) => f.url().startsWith('https://www.youtube.com/embed/'))).toBe(true)
}

async function fakeError(window: Page, code: number): Promise<void> {
  await window
    .getByTestId('fake-player')
    .evaluate((el, c) => el.dispatchEvent(new CustomEvent('fake-error', { detail: c })), code)
}

/** 除了主窗口以外的窗口（登录窗口）：地址、看不看得见 */
async function otherWindows(app: ElectronApplication): Promise<Array<{ url: string; visible: boolean }>> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      // 正在关的窗口会短暂留在列表里、但已经销毁：不算
      .filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
      .filter((w) => !w.webContents.getURL().startsWith('http://127.0.0.1'))
      .map((w) => ({ url: w.webContents.getURL(), visible: w.isVisible() })),
  )
}

/** 关掉登录窗口（除主窗口以外的那个），像用户点了红叉 */
async function closeLoginWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue
      if (!w.webContents.getURL().startsWith('http://127.0.0.1')) w.close()
    }
  })
}

/** 等登录窗口开出来、登录页载进来 */
async function waitLoginWindow(app: ElectronApplication): Promise<{ url: string; visible: boolean }> {
  await expect
    .poll(async () => (await otherWindows(app)).map((w) => w.url))
    .toEqual(['https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/'])
  return (await otherWindows(app))[0]
}

async function snap(window: Page, name: string): Promise<void> {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await window.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`) })
}

const status = (window: Page) => window.getByTestId('player-status')

test.describe('YouTube 不让在这里播（150）', () => {
  test('iframe 里有登录链接 → 说"要确认不是机器人"，给「登录 YouTube」按钮', async ({ app, window }) => {
    await fakeHttps(app, SIGN_IN_PAGE)
    await loadVideo(window, VIDEO_URL)
    await showEmbed(window)
    await fakeError(window, 150)

    const err = window.getByTestId('player-error')
    await expect(err).toContainText('YouTube 暂时要求确认你不是机器人')
    await expect(err).not.toContainText('作者')
    await expect(window.getByTestId('youtube-sign-in')).toHaveText('登录 YouTube')
    await expect(status(window)).toHaveAttribute('data-status', 'error')
    await snap(window, 'player-error-sign-in')
  })

  test('iframe 里没有登录链接 → 维持「作者禁止嵌入」，不给登录按钮', async ({ app, window }) => {
    await fakeHttps(app, BLOCKED_PAGE)
    await loadVideo(window, VIDEO_URL)
    await showEmbed(window)
    await fakeError(window, 150)

    await expect(window.getByTestId('player-error')).toHaveText('该视频的作者禁止在外部网站嵌入播放，换一个视频试试')
    await expect(window.getByTestId('youtube-sign-in')).toHaveCount(0)
    await snap(window, 'player-error-blocked')
  })

  test('看不到 YouTube 的 iframe（诊断不出来）→ 中性说法，不断言是作者禁止', async ({ window }) => {
    await loadVideo(window, VIDEO_URL)
    const started = Date.now()
    await fakeError(window, 150)

    const err = window.getByTestId('player-error')
    await expect(err).toContainText('YouTube 拒绝在这里播放这个视频（错误 150）')
    await expect(err).not.toContainText('作者禁止')
    await expect(window.getByTestId('youtube-sign-in')).toHaveCount(0)
    // 主进程最多稍等重看一秒多：不会让人干等
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

test.describe('登录 YouTube', () => {
  test('按钮开一个登录窗口（看不见、和主窗口同一个 session）；再点不另开；关掉后视频重新加载', async ({
    app,
    window,
  }) => {
    await fakeHttps(app, SIGN_IN_PAGE)
    // 同一个 session 的第三方 cookie：在 youtube.com 上种一个 SameSite=None 的 cookie，
    // 127.0.0.1 页面里的 YouTube iframe 读得到它——登录之后嵌入播放器就带得上登录状态
    // 对照：SameSite=Lax 的那个读不到——证明这个 iframe 真是"第三方"的处境，上面那条不是白验
    await app.evaluate(async ({ session }) => {
      const c = session.defaultSession.cookies
      await c.set({ url: 'https://www.youtube.com', name: 'E2E_3P', value: 'yes', secure: true, sameSite: 'no_restriction' })
      await c.set({ url: 'https://www.youtube.com', name: 'E2E_LAX', value: 'yes', secure: true, sameSite: 'lax' })
    })
    await loadVideo(window, VIDEO_URL)
    await showEmbed(window)
    const embedFrame = window.frames().find((f) => f.url().startsWith('https://www.youtube.com/embed/'))
    const cookie = await embedFrame?.evaluate(() => document.cookie)
    expect(cookie).toContain('E2E_3P=yes')
    expect(cookie).not.toContain('E2E_LAX')

    await fakeError(window, 150)
    await window.getByTestId('youtube-sign-in').click()

    const login = await waitLoginWindow(app)
    // 跑测试时一个窗口都不许弹出来（hide-windows 补丁对新窗口也生效）
    expect(login.visible).toBe(false)

    // 再点一次：还是那一个
    await window.getByTestId('youtube-sign-in').click()
    await window.waitForTimeout(300)
    expect(await otherWindows(app)).toHaveLength(1)

    // 用户自己关掉登录窗口 → 播放器重建，错误消失
    await closeLoginWindow(app)
    await expect(window.getByTestId('player-error')).toHaveCount(0)
    await expect(status(window)).toHaveAttribute('data-status', 'ready')
    await expect(status(window)).toHaveAttribute('data-video-id', VIDEO)
    // 是新建的播放器：画面那个 iframe 回到了空白，不再是刚才那个 YouTube 嵌入页
    await expect(window.getByTestId('fake-player-frame')).not.toHaveAttribute('src', /youtube/)
    // 字幕还在，跟读的句子边界也推回去了：停在第一句上
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-index', '0')
  })

  test('登录完走到 youtube.com → 登录窗口自己关掉，视频重新加载', async ({ app, window }) => {
    await fakeHttps(app, SIGN_IN_PAGE)
    await loadVideo(window, VIDEO_URL)
    await showEmbed(window)
    await fakeError(window, 150)
    await window.getByTestId('youtube-sign-in').click()
    await waitLoginWindow(app)

    // Google 登录完会把窗口带到 continue 指的 youtube.com 首页
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith('https://accounts.google.com/'))
      void w?.webContents.loadURL('https://www.youtube.com/')
    })
    await expect.poll(async () => (await otherWindows(app)).length).toBe(0)
    await expect(window.getByTestId('player-error')).toHaveCount(0)
    await expect(status(window)).toHaveAttribute('data-status', 'ready')
  })

  test('播放正常时从菜单登录、关掉登录窗口：不打断正在放的视频', async ({ app, window }) => {
    await fakeHttps(app, SIGN_IN_PAGE)
    await loadVideo(window, VIDEO_URL)
    await window.getByTestId('fake-player').evaluate((el) => {
      el.setAttribute('data-marker', 'same-player')
    })
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('youtube-login')?.click())
    await waitLoginWindow(app)
    await closeLoginWindow(app)
    await expect.poll(async () => (await otherWindows(app)).length).toBe(0)
    await window.waitForTimeout(300)
    // 还是原来那个播放器（没被重建）
    await expect(window.getByTestId('fake-player')).toHaveAttribute('data-marker', 'same-player')
  })
})
