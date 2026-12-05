import { defineConfig } from '@playwright/test'

/**
 * 在 **Vite dev server** 下跑的冒烟层。
 *
 * 和 playwright.config.ts 分开，因为两者加载渲染进程的方式根本不同：
 * 那一组跑 `npm run build` 出来的静态产物，这一组跑真正的 dev server
 * （带 Vite 的 import 分析与模块改写）。
 * "构建产物好好的、dev 下挂掉"这类问题只有这一层看得见——VAD 的 ort `.mjs`
 * 就是这么漏过去的。
 *
 * 只放"两种模式可能不一样"的用例：资源解析、模块加载。业务行为仍归 tests/e2e。
 */
export default defineConfig({
  testDir: './tests/dev',
  workers: 1,
  fullyParallel: false,
  // dev server 冷启动 + 模型加载都不快
  timeout: 120_000,
  expect: { timeout: 20_000 },
  outputDir: './artifacts/dev-results',
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
})
