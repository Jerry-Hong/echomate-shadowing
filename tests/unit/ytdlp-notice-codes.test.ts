import { describe, expect, it } from 'vitest'
import { isYtDlpError } from '../../src/components/YtDlpNotice'
import { shouldRecheckYtdlp } from '../../src/components/SelfCheck'

/**
 * yt-dlp 提示条**管哪些错误码**，以及下载结束后要不要重查状态（v2.1-M1 §4.4）。
 *
 * ## 这个文件是破坏验证逼出来的
 *
 * 2026-11-02 做 M1 的破坏验证时，两个修复被证明**在源码层整个抓不到**——
 * 把它们拆掉，1004 条单测 + 304 条 e2e 一条不红：
 *
 * | 拆掉什么 | 真实后果 | 当时唯一会红的地方 |
 * |---|---|---|
 * | 把 `NETWORK` 收进提示条管的码里 | 一次普通的抓字幕超时被说成"没能准备好字幕工具 yt-dlp"，而用户明明已经有 yt-dlp 了 | **没有任何一层会红** |
 * | 下载结束（收到 `null`）后不重查状态 | 自检栏永久停在「下载中…」，「检查」按钮再也不出现 | 只有打包用例 ④ |
 *
 * 第一行那个 bug 是写完自查发现的，**从来没有用例盯着**；第二行那个有，
 * 但只在打包层，而打包要人在机器前点钥匙串授权（§4.7 的"待本机执行"）。
 * 两条都属于"界面文案的缺陷断言抓不到"那一类：错了之后界面照常工作，
 * 只是**说错话**，而没人正面验过的那句话怎么写都绿。
 *
 * 这个仓库不做组件渲染测试（vitest `environment: 'node'`），所以走
 * `selfCheckDegraded` 的老路：把判断抽成导出的纯函数，在这里正面验。
 *
 * ## ⚠️ 第二行那个洞只补了一半
 *
 * 这里盖住的是**判断**。**接线**盖不住：把 `SelfCheck` 的 effect 改成
 * 不理 `shouldRecheckYtdlp` 的返回值，下面 7 条照样全绿（当场试过）。
 * 那一半仍然只有打包用例 ④ 会红，所以 §4.7 的"待本机执行 ②"不能省。
 */

describe('isYtDlpError：提示条管哪些码', () => {
  it('三个 yt-dlp 自己的码都认', () => {
    expect(isYtDlpError('YTDLP_NETWORK')).toBe(true)
    expect(isYtDlpError('YTDLP_DOWNLOAD')).toBe(true)
    expect(isYtDlpError('YTDLP_CHECKSUM')).toBe(true)
  })

  /**
   * ⚠️ **这条是整个文件存在的理由。**
   *
   * `NETWORK` 被抓字幕那条路占着（captions-source.ts 的抓取超时 →
   * "抓取字幕超时，检查网络后重试"）。一旦提示条把它也收进来，
   * 用户看到的是一条和他的处境完全无关的话，而且 TranscriptPanel 那条
   * 通用 alert 会因为 `!isYtDlpError(code)` 把真正该说的话让出去——
   * 于是两边都不对。
   */
  it('NETWORK 不归它管 —— 那是抓字幕超时，不是下载 yt-dlp 失败', () => {
    expect(isYtDlpError('NETWORK')).toBe(false)
  })

  it('别的码也一律不认（不能靠前缀瞎猜）', () => {
    for (const code of [
      'NO_CAPTIONS',
      'BAD_URL',
      'YT_RATE_LIMITED',
      'YTDLP_OUTDATED',
      'NO_LLM_KEY',
    ] as const) {
      expect(isYtDlpError(code), `${code} 不该被提示条接走`).toBe(false)
    }
  })

  it('没有码（undefined）时不认', () => {
    expect(isYtDlpError(undefined)).toBe(false)
  })
})

describe('shouldRecheckYtdlp：下载结束后重查一次状态', () => {
  it('下载过，然后收到 null（结束）→ 重查', () => {
    expect(shouldRecheckYtdlp(null, true)).toBe(true)
  })

  /**
   * 没下载过就收到 null，说明是别人（另一个窗口、或者上一轮的残留推送）
   * 的结束信号。重查一次不至于出错，但会白起一个子进程跑 `--version`
   * ——那是 6 秒的 PyInstaller 冷启动（§4.7 实测）。
   */
  it('没下载过却收到 null → 不重查', () => {
    expect(shouldRecheckYtdlp(null, false)).toBe(false)
  })

  it('下载中的每一次进度推送都不重查 —— 否则 150ms 一个子进程', () => {
    const p = { receivedBytes: 1024, totalBytes: 37_466_304 }
    expect(shouldRecheckYtdlp(p, false)).toBe(false)
    expect(shouldRecheckYtdlp(p, true)).toBe(false)
    // 没有 Content-Length 的那种推送也一样
    expect(shouldRecheckYtdlp({ receivedBytes: 1024, totalBytes: null }, true)).toBe(false)
  })
})
