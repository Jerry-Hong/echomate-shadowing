import { defineConfig } from '@playwright/test'

/**
 * 打包后的 .app 本体的验证（M8）。
 *
 * 和 playwright.config.ts 分开，因为这两组跑的**根本不是同一个东西**：
 * 那一组启动的是仓库里的源码（electron . + out/），这一组启动的是
 * dist/ 里那个签过名、带 asar、带 extraResources 的 .app。
 * 「dev 下好好的、装完打不开」这类问题只有后者能发现，混在一起跑的话，
 * 一次 `npx playwright test` 会悄悄把它们全带上，慢且容易误判。
 *
 * 跑之前必须先打包：npm run e2e:packaged 会替你做。
 */
const LIVE = process.env.LIVE === '1'

export default defineConfig({
  testDir: './tests/packaged',
  grep: LIVE ? /@live/ : undefined,
  grepInvert: LIVE ? undefined : /@live/,
  workers: 1,
  fullyParallel: false,
  // 打包后的应用冷启动比 dev 慢；@live 里还要真的跑一次 yt-dlp
  timeout: LIVE ? 180_000 : 90_000,
  expect: { timeout: 15_000 },
  outputDir: './artifacts/packaged-results',
  reporter: [['list'], ['html', { outputFolder: './artifacts/packaged-report', open: 'never' }]],
  use: { trace: 'retain-on-failure' },
})
