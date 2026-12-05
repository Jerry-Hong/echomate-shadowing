/**
 * 测试网络闸（v2-M0，BACKLOG #12a）。
 *
 * ## 为什么要有它
 *
 * 2026-09-30 家里的公网 IP 被 YouTube 对字幕接口 429 软限流了——新视频抓不到字幕，
 * 换手机热点立刻恢复，确认是 IP 层限流。源头是反复跑真实联网的测试：
 * 一次 `live.test.ts` = 3 次 `YtDlpCaptionsSource().fetch()`，而每次 fetch 内部
 * 又是 yt-dlp 的网页 + player API + 字幕接口好几个请求，且**每次用全新临时目录、无缓存**。
 *
 * 当时的防线全在**测试层**：`@live` 标签 + `grepInvert`、`skipIf(SMOKE)`。
 * 这道防线对"已经写好的测试"有效，对"新写的测试忘了打标签"无效——
 * 而那正是最容易发生的情况。本模块把闸挪到**代码层**：
 * 环境变量一开，真实的网络出口就根本构造不出来。
 *
 * ## 拦哪些
 *
 * 三个真实出口，各自在"真身 vs 替身"的决策点上拦：
 *   · yt-dlp 抓字幕  —— `YtDlpCaptionsSource` 构造函数（它没有注入缝）
 *   · LLM 供应商     —— `createLlmProvider` 工厂
 *   · 词典           —— `createDictionarySource` 工厂
 *
 * LLM 和词典拦在**工厂**而不是构造函数，是有意的：`OpenAiCompatibleProvider`
 * 的网络出口是注入的 `fetchImpl`，`tests/unit/llm-provider.test.ts` 里有十几处
 * 直接 `new OpenAiCompatibleProvider(..., stubFetch)` 的**完全离线**用例，
 * 闸放进构造函数会把它们一起拦掉。工厂是唯一的"真身 vs 替身"决策点，
 * 效果等价而不误伤。
 *
 * ## 谁来开闸
 *
 *   开（`SHADOW_NO_NETWORK=1`）：`vitest.config.ts` 的默认单测、
 *                                三层 Playwright fixture 在 `LIVE !== '1'` 时
 *   不开：`npm run smoke`（`SMOKE=1`）、`LIVE=1` 的各种 live 跑法、以及**正常运行的应用**
 *
 * 换句话说：**产品代码路径上这个变量永远不存在**，闸等于不存在。
 */

export const NO_NETWORK_ENV = 'SHADOW_NO_NETWORK'

type Env = Record<string, string | undefined>

export class NetworkBlockedError extends Error {
  constructor(readonly what: string) {
    super(
      `测试环境禁止${what}。\n` +
        `${NO_NETWORK_ENV}=1 时真实的网络出口一律构造不出来（见 electron/main/services/no-network.ts）。\n` +
        `· 离线测试：用替身（SHADOW_FIXTURE_CAPTIONS / SHADOW_FAKE_LLM / SHADOW_FAKE_DICT）。\n` +
        `· 真要联网：npm run smoke（SMOKE=1）或 LIVE=1 的 e2e:live，那两条不设这个变量。`,
    )
    this.name = 'NetworkBlockedError'
  }
}

/** `'0'` 和空值都当成"没开闸"——和项目里其它开关一个口径 */
export function networkBlocked(env: Env = process.env): boolean {
  const v = env[NO_NETWORK_ENV]
  return v !== undefined && v !== '' && v !== '0'
}

/**
 * @param what 人话描述这个出口在干什么，会原样出现在错误里（如"抓字幕（yt-dlp）"）
 * @throws NetworkBlockedError 闸开着时
 */
export function assertNetworkAllowed(what: string, env: Env = process.env): void {
  if (networkBlocked(env)) throw new NetworkBlockedError(what)
}
