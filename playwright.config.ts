import { defineConfig } from '@playwright/test'

/**
 * @live 是真实联网的测试。默认排除（慢、要联网、会因第三方故障而红），
 * LIVE=1 时反过来只跑它们——两者是互斥的两种模式，
 * 所以用同一个开关同时设 grep 和 grepInvert，不能在配置里写死 grepInvert
 * 再叠加命令行 --grep，那样会筛出空集。
 */
const LIVE = process.env.LIVE === '1'

export default defineConfig({
  testDir: './tests/e2e',
  grep: LIVE ? /@live/ : undefined,
  grepInvert: LIVE ? undefined : /@live/,
  // Electron 应用只有一个实例，串行跑
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: './artifacts/test-results',
  reporter: [['list'], ['html', { outputFolder: './artifacts/playwright-report', open: 'never' }]],
  use: {
    trace: 'retain-on-failure',
  },
})
