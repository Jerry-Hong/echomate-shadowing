import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

type Env = Record<string, string | undefined>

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
    // 第一次使用时下载到这里，通常是 userData/bin
    binDir ? join(binDir, 'yt-dlp') : undefined,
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
export async function ytDlpVersion(binPath: string): Promise<string> {
  const { stdout } = await execFileAsync(binPath, ['--version'], {
    timeout: 20_000,
  })
  return stdout.trim()
}

// URL 解析搬到了 shared/youtube.ts —— 渲染进程播放时也要用同一套规则。
// 这里再导出一次，主进程这侧的调用方不用改 import。
export { parseVideoId } from '@shared/youtube'
