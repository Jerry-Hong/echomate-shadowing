/**
 * 带闸启动打包版（v2.1-M7-3，TDD §10.7）。
 *
 * 🚨 打出来的 2.1.0（dist/ 里的 .app 和 dmg）**不许直接双击打开**：
 * 直接打开用的是真实数据目录，第一次启动就执行升级清库，当场清掉生词本、不可恢复（§10 开头，补充 A）。
 * M7 期间打包版只许经这个脚本启动。
 *
 * 用法：
 *   node scripts/run-packaged.mjs --dir <目录> [--dry-run]
 *
 *   --dir <目录>  必填，不设默认值。像真实数据目录 / 套着它（含软链接解析后）一律拒绝
 *   --dry-run    只打印将用的可执行文件、目录和环境变量，不启动
 *   --offline    ⚠️ 暂不可用，给了就拒绝执行（v2.1-M7-10a，BACKLOG #73 第 1 层）：
 *                它会让打包版启动时抛 NetworkBlockedError、窗口出不来。要离线就关 Wi-Fi / 拔网线
 *
 * 闸的判断都在 `packaged-launch.ts`（单测：tests/unit/run-packaged.test.ts）。
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DIST_OVERRIDE_ENV,
  buildLaunchEnv,
  describeLaunch,
  expandUserPath,
  findSingleApp,
  parseRunArgs,
  userDataProblem,
} from './packaged-launch.ts'

const ROOT = join(fileURLToPath(import.meta.url), '..', '..')

function refuse(lines) {
  for (const l of lines) console.error(l)
  process.exit(1)
}

// 闸 1：不给 --dir / --dir 后面没路径 / 不认识的参数 / --offline（暂不可用，#73）
let args
try {
  args = parseRunArgs(process.argv.slice(2))
} catch (e) {
  refuse([`拒绝启动：${e.message}`])
}

const userData = expandUserPath(args.dir)

// 闸 2 + 3：真实目录 / 套着它 / 太靠上，字符串判一次、realpath 再判一次
const problem = userDataProblem(userData)
if (problem) {
  refuse([`拒绝启动：${problem}`, `  ${userData}`, '真要用真实目录打开 2.1.0，只有 M7-9 Xixi 备份之后自己装、自己打开那一次。'])
}

// 闸 4：dist/mac*/ 下恰好一个 .app
let app
try {
  app = findSingleApp(process.env[DIST_OVERRIDE_ENV] || join(ROOT, 'dist'))
} catch (e) {
  refuse([`拒绝启动：${e.message}`])
}

// 闸 5：原来是 --offline → SHADOW_NO_NETWORK=1；M7-10a 起 --offline 在闸 1 就被拒绝（BACKLOG #73），
// 这里不再加网络闸。#73 第 2 层修好之后再把 offline 接回来
const env = buildLaunchEnv(process.env, { userData })

// 闸 6：每次启动前（含 --dry-run）打印补充 A 那句话 + 实际用的目录
for (const l of describeLaunch({ executable: app.executable, userData, env, dryRun: args.dryRun })) {
  console.log(l)
}

// 闸 7：--dry-run 到此为止
if (args.dryRun) process.exit(0)

mkdirSync(userData, { recursive: true })
const child = spawn(app.executable, [], { env, stdio: 'inherit' })
child.on('error', (e) => refuse([`启动失败：${e.message}`]))
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
