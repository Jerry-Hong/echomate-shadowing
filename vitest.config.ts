import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@shared': resolve(__dirname, 'shared') },
  },
  test: {
    // L1/L2：纯逻辑与服务层，全部离线可跑
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    /**
     * 代码层网络闸（v2 §2.1，BACKLOG #12a）。
     *
     * 这一层本来就不该碰网络，但"本来就不该"靠的是人自觉。设上这个变量之后，
     * 真实的字幕源 / LLM / 词典在这里**根本构造不出来**——
     * 新写的测试哪天不小心走到真身，会当场抛错，而不是悄悄发出去一串请求。
     *
     * ⚠️ 联网那一层（vitest.smoke.config.ts，SMOKE=1）**不设**这个变量。
     */
    env: { SHADOW_NO_NETWORK: '1' },
  },
})
