import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@shared': resolve(__dirname, 'shared') },
  },
  test: {
    // L4：真实联网。默认不跑，由 npm run smoke 设置 SMOKE=1 开启。
    include: ['tests/smoke/**/*.test.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
