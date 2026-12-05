import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test } from '@playwright/test'

/**
 * 正式构建产物里**不能**有 VAD 的测试缝。
 *
 * `window.__vadTestStream` 是给自动化验证灌一段已知语音用的
 * （Chromium 的 `--use-file-for-fake-audio-capture` 在 Electron 下不生效，
 * 见 src/vad/engine.ts）。它守在 `import.meta.env.DEV || MODE === 'development'`
 * 后面，production 构建时两个判据都被 Vite 折成 false、整段摇掉。
 *
 * 为什么值得单独一条用例：**这是个安全面**——生产应用里留一个能从
 * `window` 上塞进音频流的口子，等于给渲染进程开了一扇没人看管的门。
 * 而"摇没摇掉"完全取决于打包器的常量折叠，看源码是看不出来的，
 * 一次依赖升级或一个 `?` 写法的改动就可能让它活下来，且**没有任何报错**。
 *
 * 不需要启动应用，直接读 `npm run build` 的产物——
 * `npm run e2e` 和 `npm run verify` 都在跑 playwright 之前先构建过。
 */

const OUT = resolve(import.meta.dirname, '../..', 'out')

function filesUnder(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...filesUnder(p))
    else if (/\.(js|mjs|cjs|html)$/.test(name)) out.push(p)
  }
  return out
}

test('打包产物里搜不到 __vadTestStream', () => {
  const files = filesUnder(OUT)
  // 构建产物不在（有人直接 npx playwright test）时要红，而不是悄悄通过
  expect(files.length, '没找到 out/ 下的构建产物，先跑 npm run build').toBeGreaterThan(0)

  const leaked = files.filter((f) => readFileSync(f, 'utf8').includes('__vadTestStream'))
  expect(leaked, `测试缝漏进了正式产物：\n${leaked.join('\n')}`).toEqual([])
})
