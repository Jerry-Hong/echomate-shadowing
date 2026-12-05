import { describe, expect, it } from 'vitest'
import {
  createCaptionsSource,
  FixtureCaptionsSource,
  parseFixtureDelays,
  YtDlpCaptionsSource,
} from '../../electron/main/services/captions-source'
import {
  FixtureDictionarySource,
  FreeDictionarySource,
  createDictionarySource,
} from '../../electron/main/services/dictionary'
import { createLlmProvider } from '../../electron/main/services/llm/createProvider'
import { FakeLlmProvider } from '../../electron/main/services/llm/fake'
import { OpenAiCompatibleProvider } from '../../electron/main/services/llm/openai-compatible'
import { LlmError } from '../../electron/main/services/llm/types'
import {
  NetworkBlockedError,
  NO_NETWORK_ENV,
  networkBlocked,
} from '../../electron/main/services/no-network'

/**
 * 代码层网络闸（v2-M0 §2.1，BACKLOG #12a）。
 *
 * 背景见 `no-network.ts`：2026-09-30 反复跑 live 测试把家里的公网 IP 打进了
 * YouTube 的 429 软限流。当时的防线全在测试层（`@live` 标签 + grepInvert），
 * 对"新写的测试忘了打标签"完全无效。这一层把闸挪进代码。
 *
 * ⚠️ 本文件所有用例都**显式传 env**，不读 `process.env`：
 * `vitest.config.ts` 已经把闸打开了，用例要能同时验"开着"和"关着"两种状态，
 * 就不能依赖进程里那一份。
 */

const ON = { [NO_NETWORK_ENV]: '1' }
const OFF: Record<string, string | undefined> = {}

const LLM = { provider: 'openai-compatible' as const, baseUrl: 'https://x/v1', model: 'm' }
const KEY = 'sk-not-a-real-key'

describe('networkBlocked', () => {
  it('设了非空非 0 的值就算开闸', () => {
    expect(networkBlocked({ [NO_NETWORK_ENV]: '1' })).toBe(true)
    expect(networkBlocked({ [NO_NETWORK_ENV]: 'true' })).toBe(true)
  })

  /** 和项目里其它开关一个口径：'0' 和空值都当成没开 */
  it.each([['0', '0'], ['空字符串', ''], ['没设', undefined]])(
    '%s 当成没开闸',
    (_label, value) => {
      expect(networkBlocked({ [NO_NETWORK_ENV]: value })).toBe(false)
    },
  )

  /**
   * 这条是整个机制的前提：**产品代码路径上这个变量永远不存在**。
   * 哪天有人给它加了个"默认开"，正常运行的应用会连不上网，
   * 而表现是"抓字幕突然永远失败"。
   */
  it('没有这个变量时闸是关的——正常运行的应用走的就是这条', () => {
    expect(networkBlocked({})).toBe(false)
  })
})

describe('抓字幕（yt-dlp）', () => {
  it('闸开着时一构造就抛，不等到 fetch', () => {
    expect(() => new YtDlpCaptionsSource(ON)).toThrow(NetworkBlockedError)
  })

  it('错误信息要说清楚怎么办——否则只会看到一个莫名其妙的启动崩溃', () => {
    try {
      new YtDlpCaptionsSource(ON)
      expect.unreachable('应该抛错')
    } catch (e) {
      const msg = (e as Error).message
      expect(msg).toContain('SHADOW_FIXTURE_CAPTIONS')
      expect(msg).toContain('SMOKE=1')
      expect(msg).toContain('LIVE=1')
    }
  })

  it('闸关着时照常构造——正常运行的应用不受影响', () => {
    expect(() => new YtDlpCaptionsSource(OFF)).not.toThrow()
  })

  /**
   * 有替身时根本走不到真身，所以闸开着也不该抛。
   * 这条是默认 E2E 能跑起来的前提：`createCaptionsSource` 是在 IPC 注册时
   * 调用的，这里要是抛了，应用连窗口都出不来。
   */
  it('闸开着 + 有字幕替身 → 返回替身，不抛', () => {
    const src = createCaptionsSource({ ...ON, SHADOW_FIXTURE_CAPTIONS: '/tmp/whatever.json3' })
    expect(src).toBeInstanceOf(FixtureCaptionsSource)
  })

  it('闸开着 + 没有替身 → 抛（这正是"忘了设替身"该有的响亮失败）', () => {
    expect(() => createCaptionsSource(ON)).toThrow(NetworkBlockedError)
  })

  /**
   * v2.1-M7-5b 的两个替身旋钮（延迟、抓取记录）**只有替身读**。
   * 真身那条路在 createCaptionsSource 里先返回了；就算有人把它们设在真实环境里，
   * 走的也还是真身，而不是一个会故意变慢的东西。
   */
  it('只设了替身旋钮、没设字幕替身 → 仍是真身（旋钮不会把真身换掉）', () => {
    const src = createCaptionsSource({
      ...OFF,
      SHADOW_FIXTURE_DELAY_MS: 'UF8uR6Z6KLc=2000',
      SHADOW_FIXTURE_FETCH_LOG: '/tmp/whatever.log',
    })
    expect(src).toBeInstanceOf(YtDlpCaptionsSource)
  })

  it('替身延迟写错就当场抛，不悄悄当成 0（否则串台用例会空验着绿）', () => {
    expect(parseFixtureDelays('UF8uR6Z6KLc=2000,NQSjGEYAbJE=0')).toEqual(
      new Map([
        ['UF8uR6Z6KLc', 2000],
        ['NQSjGEYAbJE', 0],
      ]),
    )
    expect(parseFixtureDelays(undefined).size).toBe(0)
    expect(() => parseFixtureDelays('UF8uR6Z6KLc')).toThrow(/SHADOW_FIXTURE_DELAY_MS/)
    expect(() => parseFixtureDelays('UF8uR6Z6KLc=abc')).toThrow(/SHADOW_FIXTURE_DELAY_MS/)
  })
})

describe('LLM 供应商', () => {
  it('闸开着时工厂拒绝交出真身', () => {
    expect(() => createLlmProvider(LLM, KEY, ON)).toThrow(NetworkBlockedError)
  })

  it('替身不受闸影响——离线 E2E 整条查词链路就靠它', () => {
    expect(createLlmProvider(LLM, KEY, { ...ON, SHADOW_FAKE_LLM: 'ok' })).toBeInstanceOf(
      FakeLlmProvider,
    )
  })

  it('闸关着时照常交出真身', () => {
    expect(createLlmProvider(LLM, KEY, OFF)).toBeInstanceOf(OpenAiCompatibleProvider)
  })

  /**
   * **闸要排在三道 NO_LLM_KEY 检查之后。**
   *
   * "没配 key" 和 "测试环境不让联网" 是两件事，给出的下一步完全不同。
   * 闸排在前面的话，`tests/packaged/features.spec.ts` 的「没配 LLM」用例
   * （`fakeLlm: null`，验的正是 NO_LLM_KEY 这条路）会拿到一个驴唇不对马嘴的原因，
   * 而那条用例本身照样是绿的——最难查的那种。
   */
  it('闸开着但没配 key → 抛的是 NO_LLM_KEY，不是网络闸', () => {
    expect(() => createLlmProvider(LLM, null, ON)).toThrow(LlmError)
    try {
      createLlmProvider(LLM, null, ON)
      expect.unreachable('应该抛错')
    } catch (e) {
      expect(e).not.toBeInstanceOf(NetworkBlockedError)
      expect((e as LlmError).code).toBe('NO_LLM_KEY')
    }
  })

  it.each([
    ['缺模型名', { ...LLM, model: ' ' }],
    ['缺接口地址', { ...LLM, baseUrl: '' }],
  ])('闸开着但%s → 同样先报 NO_LLM_KEY', (_label, settings) => {
    try {
      createLlmProvider(settings, KEY, ON)
      expect.unreachable('应该抛错')
    } catch (e) {
      expect((e as LlmError).code).toBe('NO_LLM_KEY')
    }
  })
})

describe('词典', () => {
  it('闸开着时工厂拒绝交出真身', () => {
    expect(() => createDictionarySource(ON)).toThrow(NetworkBlockedError)
  })

  it.each([
    ['普通替身', '1'],
    ['"查不到"替身', 'none'],
  ])('%s不受闸影响', (_label, value) => {
    expect(createDictionarySource({ ...ON, SHADOW_FAKE_DICT: value })).toBeInstanceOf(
      FixtureDictionarySource,
    )
  })

  it('闸关着时照常交出真身', () => {
    expect(createDictionarySource(OFF)).toBeInstanceOf(FreeDictionarySource)
  })
})

/*
 * 这里曾有「在线真人发音」一组 5 条（v2.1-M4，BACKLOG #61：闸拦在 createAudioSource 调用时，
 * 含「闸挡住时真实 fetch 一次都不会被调用」那条替身断言），v2.1-M7-5e 随功能一起删了（ADR-8）。
 * 「查词点 🔊 主进程一次都不请求 dictionaryapi.dev」现在由 tests/e2e/lookup.spec.ts「朗读」那组
 * 用主进程 fetch 替身计数来证（同样一个字节都不出境）。
 */

/**
 * 回归点：**默认单测环境里闸必须是开着的**。
 *
 * 这条盯的不是某段逻辑，而是 `vitest.config.ts` 里那行配置还在不在。
 * 配置被删掉的话，上面所有用例照样全绿（它们都显式传 env），
 * 而真正的保护已经没了——正是这类"保护悄悄消失"的问题最值得钉一条。
 */
describe('默认单测环境', () => {
  it('npm test 跑起来时闸是开着的', () => {
    expect(process.env[NO_NETWORK_ENV]).toBe('1')
    expect(networkBlocked()).toBe(true)
  })

  it('不传 env 时真实字幕源构造不出来', () => {
    expect(() => new YtDlpCaptionsSource()).toThrow(NetworkBlockedError)
  })
})
