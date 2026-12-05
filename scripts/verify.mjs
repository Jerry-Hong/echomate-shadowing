#!/usr/bin/env node
/**
 * 一条命令跑完离线验证链路：环境自检 → 单元/服务层 → 构建 → 端到端+截图。
 * 任何一层红了就停在那一层，并明确告诉你该看哪里。
 * 联网冒烟（L4）不在这里，用 npm run smoke 单独跑。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const STEPS = [
  { name: 'L0 环境自检', cmd: 'node', args: ['scripts/doctor.mjs'] },
  // vite 只转译不做类型检查，类型错误必须单独拦一道
  { name: '类型检查', cmd: 'npx', args: ['tsc', '--noEmit'] },
  { name: 'L1/L2 单元与服务层', cmd: 'npx', args: ['vitest', 'run'] },
  { name: '构建', cmd: 'npm', args: ['run', 'build'] },
  { name: 'L3 端到端 + 截图', cmd: 'npx', args: ['playwright', 'test'] },
]

function run(step) {
  return new Promise((resolve) => {
    const child = spawn(step.cmd, step.args, {
      cwd: ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    child.on('close', (code) => resolve(code ?? 1))
  })
}

for (const step of STEPS) {
  console.log(`\n\x1b[1m▶ ${step.name}\x1b[0m`)
  const code = await run(step)
  if (code !== 0) {
    console.error(`\n\x1b[31m✗ ${step.name} 失败（退出码 ${code}）。修好这一层再继续。\x1b[0m\n`)
    process.exit(code)
  }
}

const shots = join(ROOT, 'artifacts', 'screenshots')
console.log('\n\x1b[32m✓ 全部通过。\x1b[0m')
if (existsSync(shots)) {
  const files = readdirSync(shots).filter((f) => f.endsWith('.png'))
  if (files.length > 0) {
    console.log(`\n截图（直接打开就能看到产品当前长什么样）：`)
    for (const f of files) console.log(`  ${join(shots, f)}`)
  }
}
console.log('\n联网链路另跑：npm run smoke\n')
