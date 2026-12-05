/**
 * 只读核对一个数据目录里的 shadow.db（v2.1-M7-3，TDD §10.7）。
 *
 * 打印：vocab_items / review_state 条数、study_days 天数和总时长、settings 键名和条数
 * （值只打印 study.timer.goalMs、llm.model）、recordings 条数、migration.v21.purged。
 *
 * **可以直接用在真实库上**（§0.2 ⑱，升级前后各跑一次）：只读打开、不建表、不跑迁移，
 * 目录里一个字节都不写。逻辑和理由在 `userdata-report.ts`，单测 tests/unit/inspect-userdata.test.ts。
 *
 * 用法：
 *   node scripts/inspect-userdata.mjs --dir <数据目录>
 *   node scripts/inspect-userdata.mjs --dir <数据目录> --via-copy   # 有 shadow.db-wal 时
 *
 * ⚠️ 这个文件**只用 Node 内置模块、不静态 import 任何 .ts**：版本太旧的 Node 连 .ts 都加载不了，
 * 报出来的是一堆看不懂的错。所以先查版本，再动态 import 逻辑。
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 已在 Node 24 上实测（node:sqlite 以 URL + mode=ro&immutable=1 打开）；更旧的版本没验过，一律不放行 */
export const MIN_NODE_MAJOR = 24

/** 能用返回 null，不能用返回给人看的那句话 */
export function nodeSqliteProblem(version) {
  const major = Number(String(version).replace(/^v/, '').split('.')[0])
  if (Number.isInteger(major) && major >= MIN_NODE_MAJOR) return null
  return (
    `这个脚本要用 Node 自带的 node:sqlite 只读打开数据库，需要 Node ${MIN_NODE_MAJOR} 或以上；` +
    `当前是 v${String(version).replace(/^v/, '')}。换个新版本的 Node 再跑（node --version 看版本）。`
  )
}

export async function main({ argv, nodeVersion, out, err }) {
  const problem = nodeSqliteProblem(nodeVersion)
  if (problem) {
    err(problem)
    return 1
  }
  const { runInspect } = await import('./userdata-report.ts')
  return runInspect({ argv, out, err })
}

// 被 import（单测）时不自动跑；被 node 直接执行时才跑
const self = fileURLToPath(import.meta.url)
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  process.exitCode = await main({
    argv: process.argv.slice(2),
    nodeVersion: process.versions.node,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
  })
}
