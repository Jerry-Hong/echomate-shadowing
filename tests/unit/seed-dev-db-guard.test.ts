import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 种子脚本（`scripts/seed-dev-db.ts`，v2.1 TDD §3.0）的两道闸。
 *
 * 为什么值得有用例：这个脚本会往它拿到的那个目录里**写**视频、生词卡和学习记录。
 * 写进临时库是它的本职；写进真实库就是协作规则 3 要防的那一次，
 * 而且写进去之后**分不出来哪些是种子**——真实数据里会凭空多出几条 `[种子]` 开头的视频。
 *
 * 用 spawn 而不是直接 import：这个脚本是个命令行工具，被调用时的样子就是命令行，
 * 而两道闸恰恰都在"参数怎么给"这一层。
 */
const ROOT = join(import.meta.dirname, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'seed-dev-db.ts')

function run(args: string[]): { status: number; stderr: string } {
  try {
    execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', stdio: 'pipe' })
    return { status: 0, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stderr?: string }
    return { status: err.status ?? -1, stderr: err.stderr ?? '' }
  }
}

describe('种子脚本的闸', () => {
  it('不给目录就拒绝，不猜一个默认值', () => {
    const { status, stderr } = run([])
    expect(status).toBe(1)
    expect(stderr).toContain('用法')
  })

  it('目标看起来是真实 userData 时拒绝执行', () => {
    const { status, stderr } = run(['/Users/someone/Library/Application Support/youtube-shadow-reading'])
    expect(status).toBe(1)
    expect(stderr).toContain('拒绝执行')
  })

  it('名字里带 youtube-shadow-reading 的普通目录不该被误拦', () => {
    // 闸按路径分段比对而不是 includes，否则临时目录只要名字沾边就用不了了
    const { status, stderr } = run(['/tmp/my-youtube-shadow-reading-copy/nope'])
    expect(stderr).not.toContain('拒绝执行')
    // 它会因为别的原因失败（那个目录不存在），但**不是**被闸挡的
    expect(status).not.toBe(0)
  })
})
