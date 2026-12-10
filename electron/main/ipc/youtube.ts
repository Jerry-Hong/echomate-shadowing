import { BrowserWindow, ipcMain, shell } from 'electron'
import type { EmbedDiagnosis } from '@shared/youtube-embed'
import { createYouTubeLogin, diagnoseEmbed, type YouTubeLogin } from '../services/youtube-embed'

/**
 * 嵌入播放器那几条通道（shared/youtube-embed.ts 讲了为什么要有）：
 *
 *   · `youtube:diagnose-embed` —— 播放器报 101 / 150 时，渲染进程问一句：
 *     YouTube 的 iframe 里是"要求登录"还是"作者禁止嵌入"。iframe 跨源，只有主进程读得到。
 *     看的是**发问的那个页面**里的 frame，不是随便哪个窗口；
 *   · `youtube:open-login` —— 「登录 YouTube」按钮。开一个普通窗口去 Google 登录；
 *   · `youtube:login-closed`（主 → 渲染）—— 登录窗口关了，播放页据此重新加载视频。
 *
 * 登录窗口和主窗口用**同一个 session**（默认 session，两边都不设 partition）：
 * 登录写下的 cookie 嵌入播放器才带得上。应用里没有任何地方改 cookie / 第三方 cookie 的设置。
 */
export function registerYouTubeIpc(getMainWindow: () => BrowserWindow | null): YouTubeLogin {
  const login = createYouTubeLogin({
    createWindow: () =>
      new BrowserWindow({
        width: 520,
        height: 720,
        title: '登录 YouTube',
        // 先不显示，造好、接好事件再 show（见 createYouTubeLogin）
        show: false,
        autoHideMenuBar: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          // 不设 partition：和主窗口同一个默认 session
        },
      }),
    openExternal: (url) => void shell.openExternal(url),
    onClosed: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) win.webContents.send('youtube:login-closed')
    },
  })

  ipcMain.handle('youtube:diagnose-embed', (e): Promise<EmbedDiagnosis> => {
    const wc = e.sender
    return diagnoseEmbed(() => (wc.isDestroyed() ? [] : wc.mainFrame.framesInSubtree))
  })

  ipcMain.handle('youtube:open-login', (): { opened: boolean } => login.open())

  return login
}
