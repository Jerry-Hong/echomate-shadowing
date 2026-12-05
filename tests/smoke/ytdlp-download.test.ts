import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  GithubYtDlpProvisioner,
  SUMS_ASSET,
  YTDLP_ASSET,
} from '../../electron/main/services/ytdlp-provision'
import { ytDlpVersion } from '../../electron/main/services/ytdlp'

/**
 * L4：**真的从 GitHub 下一次 yt-dlp**（v2.1-M1 §4.5）。
 *
 * ## 为什么必须有这一条
 *
 * 打包用例 ④ 已经把除了"真网络"以外的每一步都真跑了（解析重定向、流式 sha256、
 * 原子改名、chmod、`--version` 自检），但它用的是一个**本地 http server**。
 * 本地 server 不会告诉我们：
 *   · GitHub 的重定向真的长成我们解析的那个样子吗；
 *   · `SHA2-256SUMS` 的真实格式对不对得上我们那条正则；
 *   · 资产名 `yt-dlp_macos` 还在不在（上游删过 `yt-dlp_macos_legacy`）；
 *   · 37MB 在真实网络上要多久、会不会中途断。
 *
 * 记忆点：**替身不发真实请求，请求形状验不到**——离线用例全绿而真机 100% 失败，
 * 那次错在一个写死的 `response_format`。这一条就是为了不再重演。
 *
 * ## 跑法
 *
 * 默认跳过。`SMOKE=1` 才执行，而且**要先单独问 Xixi**（§2.3）。
 * 2026-10-28 批准过一次，结果记在 TDD §4.5。
 *
 * ⚠️ 只跑这一个文件：`SMOKE=1 npx vitest run --config vitest.smoke.config.ts
 * tests/smoke/ytdlp-download.test.ts`。整个 `npm run smoke` 会连着跑三次真实的
 * YouTube 抓取，而那是 2026-09-30 把家里 IP 搞成 429 的原因。
 */
const SMOKE = process.env.SMOKE === '1'
const ROOT = resolve(import.meta.dirname, '../..')

describe.skipIf(!SMOKE)('L4 真实下载 yt-dlp', () => {
  const home = mkdtempSync(join(tmpdir(), 'shadow-ytdlp-live-'))
  afterAll(() => rmSync(home, { recursive: true, force: true }))

  it(
    '从 GitHub 真下一遍：解析 tag → 校验 sha256 → 落地 → 能跑出版本号',
    async () => {
      const marks: Array<[number, number, number | null]> = []
      const p = new GithubYtDlpProvisioner({
        binDir: home,
        /*
          ⚠️ **cwd 和 env 都必须换掉，否则这条用例会绿着什么都不验。**

          2026-10-28 真踩了：第一版没传这两个，于是 `findYtDlpPath` 在
          `cwd()/resources/bin` 捡到了**开发期那份**，`ensure()` 直接短路返回，
          一个请求都没发。而用例照样全绿——报告里写着"版本 2026.08.19、
          耗时 0 秒、进度回调 0 次"，是那串数字不对才看出来的。
          （#53 的教训：空洞本身不会报警。）

          · cwd → 一个没有 resources/bin 的目录
          · env → 空对象，免得 shell 里的 YTDLP_PATH 也来短路
        */
        cwd: home,
        env: {},
        // null = 下载结束（见 YtDlpProgressPush），不记进进度点
        onProgress: (x) => {
          if (x) marks.push([Date.now(), x.receivedBytes, x.totalBytes])
        },
      })

      const t0 = Date.now()
      const path = await p.ensure()
      const elapsedMs = Date.now() - t0

      expect(existsSync(path)).toBe(true)
      const size = statSync(path).size
      expect(statSync(path).mode & 0o111, '可执行位丢了').toBeGreaterThan(0)

      const version = await ytDlpVersion(path)
      expect(version, 'yt-dlp 跑不出版本号').toMatch(/^\d{4}\.\d{2}\.\d{2}/)

      /*
        ⚠️ **这三条是在验"真的下载了"，不是在验下载结果。**
        少了它们，一次短路返回（捡到开发期那份）也会让整条用例全绿——
        而这条用例存在的全部意义就是"真的发了请求"。
      */
      expect(path.startsWith(home), `落地位置不对：${path}，说明根本没下载`).toBe(true)
      expect(marks.length, '一次进度回调都没有 —— 没真下').toBeGreaterThan(0)
      expect(elapsedMs, '耗时 0 毫秒 —— 没真下').toBeGreaterThan(0)

      /*
        这些数要记进 TDD §4.5，用来定超时和重试（Xixi 2026-10-28 要求）。

        ⚠️ **写进文件，不用 console.log。** 第一次跑的时候那串 console.log
        在 vitest 的输出里一个字都没出现（原因没查），结果一次真实下载的数据
        白拿了一遍，只能重下。写文件不受 reporter 怎么处理 stdout 影响。
        `artifacts/` 本来就在 .gitignore 里。
      */
      const total = marks.at(-1)?.[2] ?? null
      const gaps = marks.slice(1).map((m, i) => m[0] - marks[i][0])
      const report = {
        跑的时间: new Date().toISOString(),
        资产: [YTDLP_ASSET, SUMS_ASSET],
        版本: version,
        字节: size,
        MB: Number((size / 1e6).toFixed(2)),
        MiB: Number((size / 1048576).toFixed(2)),
        ContentLength: total,
        耗时秒: Number((elapsedMs / 1000).toFixed(2)),
        平均MB每秒: Number(((size / 1e6 / elapsedMs) * 1000).toFixed(2)),
        进度回调次数: marks.length,
        // 最长的一次"两块之间的间隔"。卡住超时那个旋钮就是按这个定的
        最大间隔毫秒: gaps.length > 0 ? Math.max(...gaps) : 0,
      }
      mkdirSync(join(ROOT, 'artifacts'), { recursive: true })
      writeFileSync(
        join(ROOT, 'artifacts', 'ytdlp-download.json'),
        JSON.stringify(report, null, 2),
        'utf8',
      )

      // 第二次调用必须一个请求都不发（已经在位了）
      const again = Date.now()
      expect(await p.ensure()).toBe(path)
      expect(Date.now() - again, '第二次 ensure 居然又下了一遍').toBeLessThan(500)
    },
    300_000,
  )
})
