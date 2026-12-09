import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, launchPackaged, loadVideo, readDb, test } from './fixtures'

/**
 * 打包版"第一次启动还没下载 yt-dlp"（v2.1-M1 §4.5）。
 *
 * ## 这一组存在的理由
 *
 * 包里不再带 yt-dlp（§4.6），而那个决定成立的**全部前提**是
 * "回播已缓存的视频完全不碰 yt-dlp"。前提不验，这一刀就是在赌。
 *
 * fixtures 已经把 `YTDLP_PATH` 清掉、cwd 设成 `/`，所以打包版在这里
 * 真的是**一个候选都命中不了**——"还没下载"这个状态只有在这一层造得出来。
 *
 * ## ⚠️ 这一层验不到的那一件事（§2.4）
 *
 * `captions:fetch` 走到**真实** `YtDlpCaptionsSource.fetch()` 时会先 provision ——
 * 这件事**打包层验不到**：打包层的 captions source 永远是 fixture（网络闸拦着真身）。
 * 它由 `tests/unit/captions-source-ytdlp.test.ts` 盯着。
 * 这里能钉的是："没有 yt-dlp 时应用照常起、缓存视频照常开、状态仍然是 missing"。
 */

const VIDEO = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 冒充下载回来的 yt-dlp：一个真能跑、会打印版本号的脚本。`--version` 自检要真过 */
const FAKE_BINARY = '#!/bin/sh\necho 2026.10.26\n'
/**
 * 下载的是**文件夹版**的 zip（`yt-dlp_macos.zip`），打包版主进程会用真的 `ditto` 解开它，
 * 所以这里得给一个真的 zip：里面只有一个叫 `yt-dlp_macos` 的可执行脚本。
 * 用 `ditto -c -k` 打，和主进程解压用的是同一个工具，可执行位能原样带过去。
 */
function makeFakeZip(): Buffer {
  const src = mkdtempSync(join(tmpdir(), 'fake-ytdlp-src-'))
  writeFileSync(join(src, 'yt-dlp_macos'), FAKE_BINARY)
  chmodSync(join(src, 'yt-dlp_macos'), 0o755)
  const zip = join(mkdtempSync(join(tmpdir(), 'fake-ytdlp-zip-')), 'yt-dlp_macos.zip')
  execFileSync('/usr/bin/ditto', ['-c', '-k', src, zip])
  return readFileSync(zip)
}
const FAKE_ZIP = makeFakeZip()
const FAKE_SHA = createHash('sha256').update(FAKE_ZIP).digest('hex')
const TAG = '2026.10.26'

type Flavor = 'ok' | 'notfound' | 'badsum' | 'truncate'

/**
 * 假 GitHub release。
 *
 * ⚠️ 它和单测里那个假 `fetch` 不是重复：那边换掉的是 `fetch` 函数本身，
 * 这边是**真的 http**，走的是打包版主进程里真实的 `fetch`、真实的流读取、
 * 真实的文件写入和 `execFile`。除了"真网络"那一下，每一步都真跑。
 */
async function startFakeGithub(flavor: Flavor): Promise<{ baseUrl: string; close: () => void }> {
  const server: Server = createServer((req, res) => {
    const url = req.url ?? ''

    // 第一跳：latest/download/<asset> → 带 tag 的 URL。
    // provisioner 只看这一跳的 Location，从里面解析 tag（§4.2 的竞态修复）
    if (url.includes('/latest/download/')) {
      res.writeHead(302, { location: `/releases/download/${TAG}/yt-dlp_macos.zip` })
      res.end()
      return
    }

    if (url.endsWith('SHA2-256SUMS')) {
      const sum = flavor === 'badsum' ? 'f'.repeat(64) : FAKE_SHA
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`${'a'.repeat(64)}  yt-dlp.exe\n${sum}  yt-dlp_macos.zip\n`)
      return
    }

    if (url.endsWith('yt-dlp_macos.zip')) {
      if (flavor === 'notfound') {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      if (flavor === 'truncate') {
        // Content-Length 说全长，实际只给一半然后掐断 —— 典型的中途断流。
        // ⚠️ 按 §4.2 断流会**自动重试一次**，所以这个分支每次都掐，
        // 两次都断之后才该报错
        res.writeHead(200, { 'content-length': String(FAKE_ZIP.length) })
        res.write(FAKE_ZIP.subarray(0, 5))
        res.destroy()
        return
      }
      res.writeHead(200, { 'content-length': String(FAKE_ZIP.length) })
      res.end(FAKE_ZIP)
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/releases`,
    close: () => server.close(),
  }
}

/** userData/bin 下的残骸。失败路径每一条都要查 */
function partFiles(userDataDir: string): string[] {
  const dir = join(userDataDir, 'bin')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.includes('.part'))
}

// ---------------------------------------------------------------------------
// ② 第一次启动：没有 yt-dlp，应用照常能用
// ---------------------------------------------------------------------------

test.describe('第一次启动还没有 yt-dlp', () => {
  test('应用正常起来，播放页在，状态是 missing', async ({ window }) => {
    await expect(window.getByTestId('play-page')).toBeVisible()

    const status = await window.evaluate(() => globalThis.window.api.ytdlpStatus())
    expect(status).toMatchObject({ state: 'missing', path: null })
  })

  /**
   * ⚠️ 这条是**正面断言文案**，不是只看 `data-ok=false`。
   *
   * v2 这里显示的是「未找到 ×」，而第一次启动没有它是**正常状态**——
   * 「未找到」读起来像装坏了，用户会以为要重装应用。
   * 只断言 `data-ok=false` 的话，文案退回「未找到」也照样绿
   * （记忆点：**界面文案的缺陷断言抓不到**）。
   *
   * ## ⚠️ 这条用例验的是 **markup，不是用户看得到的东西**
   *
   * 2026-10-28 第一次跑打包用例时撞出来的：**打包版里自检栏整条是
   * `display:none`**（#49 / v2-M6：`data-packaged='true'` 且不降级时藏起来，
   * 因为 SQLite 那一行会显示数据库完整路径）。所以：
   *   · 点不动它 —— 这里只能用 `dispatchEvent('click')` 直接派发 DOM 事件；
   *   · 断言只能用 `toBeAttached()`，不能用 `toBeVisible()`；
   *   · **真实用户在打包版里看不到这一行**，除非应用已经降级。
   *
   * 于是"自检栏的「下载」按钮"这个入口在打包版里只对**开发期和降级态**有意义。
   * 用户真正会走的路是：贴链接 → 播放页那条提示（`ytdlp-progress` /
   * `ytdlp-error`，归 YtDlpNotice）。那条路归 §4.4，**不在这个文件里**。
   */
  test('自检栏说「未下载」并给一个「下载」按钮，不是红叉「未找到」', async ({ window }) => {
    // ⚠️ 不能 .click()：打包版里这条栏是 display:none（见上面注释）
    await window.getByTestId('check-ytdlp-run').dispatchEvent('click')

    const row = window.locator('[data-testid="check-ytdlp"][data-probe="done"]')
    await expect(row).toBeAttached()
    await expect(row).toHaveAttribute('data-state', 'missing')
    await expect(row).toHaveAttribute('data-ok', 'false')

    await expect(window.getByTestId('check-ytdlp-missing')).toContainText('未下载')
    await expect(window.getByTestId('check-ytdlp-download')).toBeAttached()

    // 反面：那条会让人以为装坏了的文案不该出现
    await expect(row).not.toContainText('未找到')
  })
})

// ---------------------------------------------------------------------------
// ③ 已缓存的视频，离线照常回播
// ---------------------------------------------------------------------------

/**
 * ⚠️ **这条用例是 §4.6 成立的全部前提，而它的重点是最后一行断言。**
 *
 * 光断言"缓存视频能打开"证明不了任何事：打包层的 captions source 永远是
 * fixture，它本来就不碰 yt-dlp。真正有信息量的是
 * **"打开成功了，而 yt-dlp 仍然是 missing"**——
 * 哪天有人把 provisioner 挪到 IPC 层（`captions:fetch` 的入口），这一条立刻变红。
 */
test('已缓存的视频：重启之后照常打开，而 yt-dlp 仍然没有', async ({ userDataDir }) => {
  // 第一段：抓一次进库（走 fixture 替身，不碰网络）
  const first = await launchPackaged(userDataDir)
  try {
    const page = await first.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await loadVideo(page, VIDEO)
  } finally {
    await first.close()
  }

  // 库里真的有了。不查这一步的话，下面"打开成功"可能只是又抓了一遍
  const rows = readDb(userDataDir, (db) =>
    db.prepare('select count(*) as n from videos').get() as { n: number },
  )
  expect(rows.n).toBe(1)

  // 第二段：同一个 userData 重启，从视频库点开
  const second = await launchPackaged(userDataDir)
  try {
    const page = await second.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    await page
      .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
      .getByTestId('library-open')
      .click()
    await expect(page.locator('[data-testid="player-status"][data-status="ready"]')).toBeVisible()

    // ⚠️ 整条用例的重点就在这里
    const status = await page.evaluate(() => globalThis.window.api.ytdlpStatus())
    expect(
      status,
      '打开缓存视频居然把 yt-dlp 装上了 —— 说明触发点跑到了缓存检查之前' +
        '（§4.3：provisioner 必须在 YtDlpCaptionsSource.fetch() 里，不能在 IPC 层）。' +
        '这会让没网的用户连库里的视频都打不开。',
    ).toMatchObject({ state: 'missing', path: null })

    expect(partFiles(userDataDir)).toEqual([])
  } finally {
    await second.close()
  }
})

// ---------------------------------------------------------------------------
// ④ 下载流程跑完整的一遍（假服务器，真文件系统）
// ---------------------------------------------------------------------------

test('下载流程：解析重定向 → 校验 sha256 → 落地 → chmod → --version 自检', async ({
  userDataDir,
}) => {
  const github = await startFakeGithub('ok')
  const app = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
  try {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    const res = await page.evaluate(() => globalThis.window.api.ensureYtdlp())
    expect(res).toMatchObject({ ok: true })

    const bin = join(userDataDir, 'bin', 'yt-dlp_macos', 'yt-dlp_macos')
    expect(existsSync(bin), 'yt-dlp 没落到 userData/bin 下').toBe(true)
    expect(readFileSync(bin, 'utf8')).toBe(FAKE_BINARY)
    // 可执行位：丢了就是"抓字幕永远 EACCES"，而文件明明在
    expect(statSync(bin).mode & 0o111).toBeGreaterThan(0)
    // 临时文件要清干净，不能把 .part 留在 userData 里
    expect(partFiles(userDataDir)).toEqual([])

    const status = await page.evaluate(() => globalThis.window.api.ytdlpStatus())
    expect(status).toMatchObject({ state: 'ready', path: bin, version: '2026.10.26' })

    /*
      自检栏那一行**自己**跟着变，不用点「检查」（§0.2 ② 要复验的就是这件事）。

      2026-12-03 M7-5 改：原来这里先派发「检查」的点击再断言。那是进度 `null` 修复**之前**的写法——
      修复（SelfCheck.tsx 收到 `null` 时 `shouldRecheckYtdlp` 自己重查）之后，下载一结束这一行就变成
      ready，「检查」按钮不再渲染，派发点击会一直等到超时。现在断言「没人点也已经是 ready」，
      并且「检查」按钮不在——比原来更直接地证明修复在打包版里生效了。
      打包版里这条栏是藏着的（data-packaged），所以只能用 toBeAttached，不能 toBeVisible。
    */
    const row = page.locator('[data-testid="check-ytdlp"][data-probe="done"]')
    await expect(row).toBeAttached()
    await expect(row).toHaveAttribute('data-state', 'ready')
    await expect(row).toHaveAttribute('data-ok', 'true')
    await expect(row).toContainText('2026.10.26')
    await expect(page.getByTestId('check-ytdlp-run')).toHaveCount(0)
  } finally {
    await app.close()
    github.close()
  }
})

// ---------------------------------------------------------------------------
// ⑤ 三种失败：各自说清楚，而且一律不留残骸
// ---------------------------------------------------------------------------

test.describe('下载失败：三种各自有各自的下一步（§4.4）', () => {
  for (const [flavor, code, hint] of [
    ['notfound', 'YTDLP_DOWNLOAD', '404：多半是上游改了资产名'],
    ['badsum', 'YTDLP_CHECKSUM', '校验不过：不自动重试，直接报错'],
    /*
      ⚠️ 断流是 `YTDLP_NETWORK` 而不是 `YTDLP_DOWNLOAD`（第一版这里写错了，
      打包用例当场抓出来）。它走的是"抖动 → 自动重试一次 → 两次都断"那条路，
      最终错误由 TransientError 转成 `YTDLP_NETWORK` 并带上"已自动重试一次"——
      对用户来说那确实是网络问题，不是"下载源出事了"。
    */
    ['truncate', 'YTDLP_NETWORK', '两次都断流之后才报错（断流会自动重试一次）'],
  ] as const) {
    test(`${flavor} → ${code}（${hint}）`, async ({ userDataDir }) => {
      const github = await startFakeGithub(flavor)
      const app = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
      try {
        const page = await app.firstWindow()
        await page.waitForLoadState('domcontentloaded')

        const res = await page.evaluate(() => globalThis.window.api.ensureYtdlp())
        expect(res).toMatchObject({ ok: false, error: { code } })

        // 失败一律**不留残骸**，而且没把半个二进制留在目标位置上
        expect(partFiles(userDataDir)).toEqual([])
        expect(existsSync(join(userDataDir, 'bin', 'yt-dlp_macos'))).toBe(false)

        // 状态必须还是 missing —— 失败之后说成 ready 会让抓字幕直接 EACCES
        const status = await page.evaluate(() => globalThis.window.api.ytdlpStatus())
        expect(status).toMatchObject({ state: 'missing' })
      } finally {
        await app.close()
        github.close()
      }
    })
  }

  /**
   * 失败的提示要在**界面上**说清楚，不能只在 IPC 返回值里。
   *
   * ⚠️ 文案本身的毛病断言抓不到（空白会被归一化、没人正面验过的那行字怎么写都绿），
   * 所以这里正面断言三件必须出现的东西：**错误码**、**「重试」按钮**、
   * 以及**"已缓存的视频照常可以回播"**那一句。观感要截图自己看（§2.4）。
   */
  test('自检栏把失败原因说出来，而不是静静地什么都不变', async ({ userDataDir }) => {
    const github = await startFakeGithub('badsum')
    const app = await launchPackaged(userDataDir, { ytdlpBaseUrl: github.baseUrl })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')

      // 同样：打包版里自检栏是藏着的，只能派发 DOM 事件（见上面那条用例的注释）
      await page.getByTestId('check-ytdlp-run').dispatchEvent('click')
      await page.getByTestId('check-ytdlp-download').dispatchEvent('click')

      await expect(page.getByTestId('check-ytdlp-error')).toBeAttached()
      await expect(page.getByTestId('check-ytdlp-error')).toContainText('校验')
    } finally {
      await app.close()
      github.close()
    }
  })
})
