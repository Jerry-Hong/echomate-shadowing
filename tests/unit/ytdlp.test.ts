import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findYtDlpPath, parseVideoId, ytDlpCandidates } from '../../electron/main/services/ytdlp'

/**
 * 开发期那份二进制（`npm run fetch:ytdlp` 下下来的）。
 * **在不在都算正常**：M1 之后它既不随包带也不随仓库带（§4.6）。
 */
const DEV_BIN = join(process.cwd(), 'resources', 'bin', 'yt-dlp')

// parseVideoId 的完整用例在 youtube.test.ts；这里只确认主进程侧的再导出没断。
describe('ytdlp 服务', () => {
  it('仍然导出 parseVideoId 给主进程用', () => {
    expect(parseVideoId('https://youtu.be/UF8uR6Z6KLc')).toBe('UF8uR6Z6KLc')
  })

  /**
   * ⚠️ **只在开发期那份二进制真的在的时候才断言**（2026-11-07，Xixi 在新 MacBook 上发现）。
   *
   * M1 之后 yt-dlp 既不随包带、也不随仓库带：`resources/bin/yt-dlp` 是
   * `npm run fetch:ytdlp` 下下来的，**新机器上没有它是正常状态**（§4.1 / §4.6）——
   * 这条用例原来在那种机器上会红，而红的是环境、不是产品。
   * 一条经常因为环境红的用例，下一次真的坏了也不会有人当回事。
   *
   * ⚠️⚠️ **跳过的判据只有一个：那个文件不存在。**
   * "存在但候选顺序错了""存在但跑不起来"一律照旧变红——
   * 判据写宽成"找不到 / 探测失败就跳过"的话，这条用例就再也不会红了，
   * 而它正是用来钉住"开发期那个候选还在"的（候选表那条在下面，不依赖文件在不在）。
   *
   * ⚠️ 也**不许**为了让它变绿就去自动下载（Xixi 2026-11-07 定）：
   * 跑测试顺手发一个 37MB 的网络请求，违背红线 ②（离线测试）。
   */
  it('在仓库内找得到开发期那份二进制（没有就跳过）', (ctx) => {
    if (!existsSync(DEV_BIN)) {
      // 默认 reporter 不印 skip 的原因，所以这里自己说一声
      console.warn(
        `[跳过]「在仓库内找得到开发期那份二进制」：${DEV_BIN} 不在。` +
          `M1 之后这是正常状态，要它的话跑 npm run fetch:ytdlp。`,
      )
      ctx.skip(`${DEV_BIN} 不在（新机器没跑过 npm run fetch:ytdlp）`)
      return
    }

    const p = findYtDlpPath()
    expect(p).not.toBeNull()
    expect(existsSync(p as string)).toBe(true)
  })

  /**
   * v2.1-M1 §4.1：**找不到时返回 null，不抛**。
   *
   * 这条不是在测一个 null。throw 的语义是"装坏了"，而"还没下载"是
   * 正常的首次状态——照旧抛的话，用户第一次贴链接看到的会是一条技术报错，
   * 而上层也没法分辨"该去下载"和"真的坏了"。
   */
  it('一个候选都不存在时给 null，不抛', () => {
    // cwd 换成一个没有 resources/bin 的目录，否则仓库里那份永远会被捡到
    expect(
      findYtDlpPath('/nonexistent-bin-dir', { YTDLP_PATH: '/nonexistent/yt-dlp' }, '/nonexistent'),
    ).toBeNull()
  })

  /**
   * ⚠️ 候选里**不再有** `process.resourcesPath/bin`（v2.1-M1 §4.6：包里不带种子了）。
   *
   * 这条是正面钉住"那个候选真的没了"。少了它，哪天有人把 extraResources
   * 加回来，代码这边会照旧从包里捡到一份——于是"首次下载"这条路
   * **在打包版里永远走不到**，而三层测试全绿（它们都靠 YTDLP_PATH）。
   */
  it('候选只有四个：YTDLP_PATH → userData/bin 的文件夹版 → 旧的单文件版 → 开发期 resources/bin', () => {
    const candidates = ytDlpCandidates('/tmp/fake-user-data/bin', { YTDLP_PATH: '/x/yt-dlp' })
    expect(candidates).toEqual([
      '/x/yt-dlp',
      // 文件夹版排在旧的单文件版前面：两份都在时用快的那份
      '/tmp/fake-user-data/bin/yt-dlp_macos/yt-dlp_macos',
      '/tmp/fake-user-data/bin/yt-dlp',
      join(process.cwd(), 'resources', 'bin', 'yt-dlp'),
    ])
    expect(candidates.some((c) => c.includes('Resources/bin'))).toBe(false)
  })

  it('没传 binDir 时就少一个候选，而不是拼出一个空路径', () => {
    expect(ytDlpCandidates(undefined, {})).toEqual([
      join(process.cwd(), 'resources', 'bin', 'yt-dlp'),
    ])
  })
})
