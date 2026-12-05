/**
 * `dev:tmp` 和种子脚本**共用的那一道目录闸**（v2.1-M4-0）。
 *
 * 为什么要单独一个文件：这两个脚本都会往它们拿到的那个目录里**写**，
 * 而 `dev:tmp --reset` 还会把整个目录 `rm -rf` 掉。闸各写一份的结果是
 * 其中一份迟早漏一种情形——而漏掉的那一次就是协作规则 3 要防的那一次。
 *
 * ⚠️ 判断全做成**纯函数**，由 `tests/unit/dev-userdata-path.test.ts` 逐条钉住。
 * 记忆点：没人正面验过的那一步，删了也不会红——而这里"删了不会红"的代价
 * 是真实数据目录。
 */
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * 真实 userData 的目录名 = package.json 的 `name`（见 electron-builder.yml 的注释）。
 * macOS 上真实目录是 `~/Library/Application Support/<这个名字>/`。
 */
export const APP_DIR_NAME = 'youtube-shadow-reading'

/**
 * `dev:tmp` 在自己管的目录里留下的记号。
 *
 * ⚠️⚠️ **它是 `--reset` 唯一的通行证。** `--dir` 放开之后，
 * `--reset --dir ~/Documents` 这种手滑会把一整个 Documents 删掉——
 * 黑名单挡不住这个（挡得住的只有"我想到的那几个目录"）。
 * 改成"只删我自己建过的目录"之后，这件事由结构保证：
 * 没有这个文件的非空目录，`--reset` 一律拒绝。
 */
export const MARKER_FILE = '.echomate-dev-userdata'

/** `--dir` / `SHADOW_DEV_USER_DATA` 都没给时用的默认目录（和 M0 以来一样） */
export function defaultDevUserData(tmp = tmpdir()): string {
  return join(tmp, 'echomate-dev-userdata')
}

/**
 * 真实 userData 目录的形状：`~/Library/Application Support/youtube-shadow-reading/`。
 *
 * 这道闸挡的不是手滑打错字，是**把真实目录当参数传进来**。
 * 判断按路径**分段**比对，不用 `includes`：`/tmp/my-youtube-shadow-reading-copy`
 * 不该被误拦（那是个普通目录，名字沾边而已）。
 */
export function looksLikeRealUserData(dir: string): boolean {
  const parts = dir.split('/').filter(Boolean)
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === 'Application Support' && parts[i + 1] === APP_DIR_NAME) return true
  }
  return false
}

/** 这台机器上真实 userData 的完整路径 */
export function realUserData(home = homedir()): string {
  return join(home, 'Library', 'Application Support', APP_DIR_NAME)
}

/**
 * 目标目录**套着**真实数据目录（是它的祖先）。
 *
 * ⚠️ 这一条是 `--dir` 带来的新风险，`looksLikeRealUserData` 盖不住它：
 * `--dir ~/Library/Application\ Support` 本身不长得像真实目录，
 * 但 `--reset` 会把它整个删掉，真实库跟着一起走。
 */
export function containsRealUserData(dir: string, home = homedir()): boolean {
  // 根目录当然套着一切。不特判的话 `real.startsWith('//')` 为假，它会漏过这一条
  // （还轮得到"太靠上"去拦，但那句理由说的不是真正要紧的那件事）
  if (dir === '/') return true
  const real = realUserData(home)
  return real === dir || real.startsWith(`${dir}/`)
}

/**
 * 把用户给的那个路径变成一个绝对路径。
 *
 * 处理 `~/`：npm 的脚本串由 sh 展开，但 `SHADOW_DEV_USER_DATA=~/x` 带引号时
 * 会原样传进来一个字面量 `~`。不展开的表现是在**仓库里**建出一个叫 `~` 的目录，
 * 而那个目录会被 `git status` 看见。
 */
export function expandUserPath(input: string, home = homedir()): string {
  const raw = input.trim()
  if (raw === '~') return home
  if (raw.startsWith('~/')) return join(home, raw.slice(2))
  // 相对路径按**当前工作目录**算（和 cd 之后敲 ls 的直觉一致）
  return resolve(raw)
}

/**
 * 这个目录能不能用。能用返回 `null`，不能用返回**给人看的那句理由**。
 *
 * 顺序是故意的：先说"这是真实目录"（最要紧的那条），再说套着它，
 * 最后才说太靠上。三条说的不是同一件事，合并成一句的话用户不知道该改什么。
 */
export function devUserDataProblem(dir: string, home = homedir()): string | null {
  if (looksLikeRealUserData(dir)) {
    return '这看起来是真实数据目录。dev:tmp 只往临时目录写（协作规则 3）。'
  }
  if (containsRealUserData(dir, home)) {
    return '这个目录套着真实数据目录，--reset 会把真实数据一起删掉。'
  }
  if (dir === '/' || dir === home) {
    return '这个目录太靠上了（/ 或你的主目录），--reset 会删掉远超预期的东西。'
  }
  // 深度不足 2 段的绝对路径（/tmp、/Users）同理：reset 的后果太大
  if (dir.split('/').filter(Boolean).length < 2) {
    return '这个目录太靠上了（只有一层），--reset 会删掉远超预期的东西。'
  }
  return null
}

/**
 * `--dir <path>` / `SHADOW_DEV_USER_DATA` / 默认值，按这个优先级挑一个。
 *
 * ⚠️ `--dir` 后面没跟路径时**报错，不退回默认值**：
 * 退回去的表现是"我指定了目录，它却还在用临时目录"——key 和「关于我」
 * 每轮都要重填，而用户只会以为复用根本没做（§2.4 的那一类）。
 */
export function pickDevUserData(opts: {
  argv?: readonly string[]
  env?: Record<string, string | undefined>
  home?: string
  tmp?: string
}): { dir: string; from: 'flag' | 'env' | 'default' } {
  const argv = opts.argv ?? []
  const env = opts.env ?? {}
  const home = opts.home ?? homedir()

  const i = argv.indexOf('--dir')
  if (i >= 0) {
    const raw = argv[i + 1]
    if (!raw || raw.startsWith('--')) throw new Error('--dir 后面要跟一个目录路径')
    return { dir: expandUserPath(raw, home), from: 'flag' }
  }

  const fromEnv = env.SHADOW_DEV_USER_DATA?.trim()
  if (fromEnv) return { dir: expandUserPath(fromEnv, home), from: 'env' }

  return { dir: defaultDevUserData(opts.tmp), from: 'default' }
}
