import { existsSync } from 'node:fs'
import { expect, positionMs, shoot, test, fillUrl } from './fixtures'

/**
 * @live —— 真实 YouTube 播放。默认 npm run verify 不跑（慢、要联网、会因别人的故障而红），
 * 用 npm run e2e:live 单独跑。
 *
 * 它验证的是假播放器验证不了的那部分：CSP 是否放行、IFrame API 能否加载、
 * file:// 这个 origin 下 YouTube 播放器能否正常工作。
 */

test.use({ fakePlayer: false })
test.describe.configure({ timeout: 120_000 })

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test('@live 真实 YouTube 视频能加载、播放、暂停', async ({ window }) => {
  const consoleErrors: string[] = []
  window.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await fillUrl(window, URL)
  await window.getByTestId('load-button').click()

  // 加载真播放器要装脚本、建 iframe、握手，给足时间
  await window
    .locator('[data-testid="player-status"][data-status="ready"]')
    .waitFor({ timeout: 60_000 })

  await expect(window.getByTestId('player-error')).toHaveCount(0)
  // 真的建出了 YouTube 的 iframe，而不是停在占位符
  await expect(window.locator('.stage iframe')).toHaveCount(1)

  /*
    应用自己不画播放键和进度条（用的是视频上的原生控件），所以这里用空格键来播 / 停：
    字幕还没好时空格就是普通的播放 / 暂停，走的是同一个播放器接口。
    位置真的在走，说明和播放器的通信是通的。
    ⚠️ 原生控件本身（点 iframe 里的播放键、拖它的进度条）这里点不到——
    那是 YouTube 的界面，位置和结构都不归我们管，只能真机上手验。
  */
  const status = window.getByTestId('player-status')
  await window.keyboard.press('Space')
  await expect(status).toHaveAttribute('data-status', 'playing', { timeout: 30_000 })
  await expect.poll(() => positionMs(window), { timeout: 30_000 }).toBeGreaterThan(1500)

  await window.keyboard.press('Space')
  await expect(status).toHaveAttribute('data-status', 'paused', { timeout: 15_000 })

  const shot = await shoot(window, 'player-live')
  expect(existsSync(shot)).toBe(true)

  // CSP 拦截会以 console error 的形式出现，很容易被忽略成"看起来能播"
  const csp = consoleErrors.filter((t) => /Content Security Policy|Refused to/i.test(t))
  expect(csp, `CSP 拦截了资源：\n${csp.join('\n')}`).toEqual([])
})
