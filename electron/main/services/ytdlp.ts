import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

type Env = Record<string, string | undefined>

/**
 * ## 为什么换成「文件夹版」（onedir）
 *
 * yt-dlp 的 macOS 发布有两种打包：
 *   · `yt-dlp_macos`：**单文件**。每次启动都要先把整个 Python 运行时解到临时目录，
 *     macOS 再把这批新文件扫一遍。实测（Apple 芯片，2026-12）每次 `--version` 约 **22 秒**，
 *     而且每次都这么慢——因为每次解出来的都是"新文件"。
 *   · `yt-dlp_macos.zip`：**文件夹版**。解压一次，之后直接运行。同一台机器上
 *     第一次运行 7～24 秒（系统扫一遍），**之后每次约 0.4 秒**。
 *
 * 抓字幕每次都要启动一遍 yt-dlp，所以单文件版让"贴链接 → 字幕出现"固定多等二十多秒。
 * 文件夹版落在 `<binDir>/yt-dlp_macos/`，可执行文件是里面的 `yt-dlp_macos`。
 */
export const YTDLP_DIR = 'yt-dlp_macos'
export const YTDLP_EXE = 'yt-dlp_macos'

/** 文件夹版的可执行文件 */
export function onedirBinPath(binDir: string): string {
  return join(binDir, YTDLP_DIR, YTDLP_EXE)
}

/** 2.1.0 及以前下载的单文件版。还能用，只是慢；provisioner 会找机会把它换掉 */
export function legacyBinPath(binDir: string): string {
  return join(binDir, 'yt-dlp')
}

/** 平时取版本号的超时 */
export const VERSION_TIMEOUT_MS = 20_000
/**
 * **刚装好那一次**的超时。新解压出来的文件第一次运行要被系统扫一遍，
 * 实测最长 24 秒——比平时的 20 秒还长，用平时的超时会把一份好的 yt-dlp 判成"跑不起来"。
 */
export const FIRST_RUN_TIMEOUT_MS = 120_000

/**
 * yt-dlp 二进制的定位与调用（v2.1-M1 §4.1 改过一次）。
 *
 * ## 候选顺序，和它为什么变了
 *
 * v2 的顺序是 `YTDLP_PATH` → `process.resourcesPath/bin` → `cwd()/resources/bin`，
 * 找不到就 **throw**。v2.1 把中间那个候选**去掉了**（包里不再带种子，§4.6），
 * 换成 userData 下第一次使用时下载的那份，而且**找不到不再 throw**。
 *
 * ⚠️ 不 throw 这件事是有意的：throw 的语义是"装坏了"，而"还没下载"是
 * **正常的首次状态**。照旧 throw 的话，用户第一次贴链接看到的会是一条技术报错。
 * 所以这里返回 `null`，由上层决定是触发下载还是提示用户（见 ytdlp-provision.ts）。
 */
export function ytDlpCandidates(
  binDir?: string,
  env: Env = process.env,
  /**
   * 开发期那个候选的基准目录。**只为测试留的缝**：
   * 仓库里 `resources/bin/yt-dlp` 真的存在，所以在仓库里跑的单测
   * 无论怎么设 binDir 都会捡到它，于是"还没下载"那条路根本验不到。
   * 打包用例用的是同一招（把 cwd 设成 `/`，见 tests/packaged/fixtures.ts）。
   */
  cwd: string = process.cwd(),
): string[] {
  return [
    // 测试和开发期的逃生口。打包用例会**刻意清掉它**（tests/packaged/fixtures.ts），
    // 否则"包里到底有没有"就验不到了
    env.YTDLP_PATH,
    // 第一次使用时下载到这里（文件夹版），通常是 userData/bin/yt-dlp_macos/
    binDir ? onedirBinPath(binDir) : undefined,
    // 旧版本留下的单文件。排在文件夹版**后面**：两份都在时用快的那份
    binDir ? legacyBinPath(binDir) : undefined,
    // **只有开发期存在**：打包后 cwd 跟项目目录没有半点关系（打包用例把 cwd 设成 '/'）
    join(cwd, 'resources', 'bin', 'yt-dlp'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0)
}

/** 找得到就给绝对路径，找不到给 `null`（**不抛**，理由见上） */
export function findYtDlpPath(
  binDir?: string,
  env: Env = process.env,
  cwd: string = process.cwd(),
): string | null {
  for (const p of ytDlpCandidates(binDir, env, cwd)) {
    if (existsSync(p)) return p
  }
  return null
}

/**
 * 跑 `--version`。
 *
 * 路径是**显式传进来**的，不在函数里自己找：调用方（provisioner 的自检、
 * 自检栏的状态查询）本来就已经拿着那个路径了，让这里再找一遍只会给出
 * "校验了 A、跑的是 B"的可能。
 */
export async function ytDlpVersion(
  binPath: string,
  timeoutMs: number = VERSION_TIMEOUT_MS,
): Promise<string> {
  const { stdout } = await execFileAsync(binPath, ['--version'], {
    timeout: timeoutMs,
  })
  return stdout.trim()
}

// URL 解析搬到了 shared/youtube.ts —— 渲染进程播放时也要用同一套规则。
// 这里再导出一次，主进程这侧的调用方不用改 import。
export { parseVideoId } from '@shared/youtube'
