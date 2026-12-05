#!/usr/bin/env node
/**
 * 把 VAD 运行时需要的资源从 node_modules 拷到 `src/public/vad/`（v1-M4 spike）。
 *
 * **为什么必须本地化**：`@ricky0123/vad-web` 和 `onnxruntime-web` 默认会按
 * 相对路径去 fetch 模型、AudioWorklet 和 wasm；一旦没放对地方，很多示例项目
 * 会退而从 CDN（jsdelivr/unpkg）拉——那在打包后的应用里必然失败：
 * 渲染进程走的是本地 http 伺服 + 严格 CSP，根本不允许外部来源，
 * 而且离线时整条跟读链路会挂掉。所以运行时**只准从本地加载**。
 *
 * 放在 `src/public/` 下是因为 Vite 会把它原样拷到 `out/renderer/`，
 * dev 和打包后走的是同一条路径（`/vad/...`），不必写两套逻辑。
 *
 * 这些文件不入库（见 .gitignore）：wasm 单个就 14 MB，属于可重新生成的产物。
 *
 * 用法：npm run vad:assets
 */
import { copyFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEST = join(ROOT, 'src', 'public', 'vad')

// 直接拼路径而不是 require.resolve：这两个包的 exports 字段没有导出
// package.json，resolve 会抛 ERR_PACKAGE_PATH_NOT_EXPORTED。
const vadDist = join(ROOT, 'node_modules', '@ricky0123', 'vad-web', 'dist')

/**
 * 只有这两个走 public/。
 *
 * onnxruntime-web 的 `.mjs` / `.wasm` **不在这里**——它们由 Vite 的 `?url`
 * 接管（见 src/components/VadSpike.tsx 的「资源怎么解析」）。
 * 原因：ort 是用 `import()` 去加载那个 `.mjs` 的，而 Vite 的 import 分析
 * **不允许 import `public/` 下的文件**，dev 下会直接报
 * "This file is in /public and should not be imported from source code"，
 * 接着 ort 报 `no available backend found`。构建产物没有这道分析，
 * 所以那个 bug **只在 dev 复现**。
 */
const FILES = [
  // VAD 模型本体（Silero v5）。fetch(baseAssetPath + 这个名字)
  [vadDist, 'silero_vad_v5.onnx'],
  // AudioWorklet 处理器：audioWorklet.addModule(baseAssetPath + 这个名字)
  [vadDist, 'vad.worklet.bundle.min.js'],
]

mkdirSync(DEST, { recursive: true })

for (const [from, name] of FILES) {
  const src = join(from, name)
  const dst = join(DEST, name)
  copyFileSync(src, dst)
  const mb = (statSync(dst).size / 1024 / 1024).toFixed(1)
  console.log(`  ${name.padEnd(34)} ${mb} MB`)
}

console.log(`\n已拷到 ${DEST}`)
console.log('dev 与打包后都从 /vad/ 这个路径加载，运行时不碰 CDN。')
console.log('（ort 的 .mjs/.wasm 由 Vite ?url 接管，不在这里拷。）')
