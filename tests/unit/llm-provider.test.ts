import { describe, expect, it, vi } from 'vitest'
import { createLlmProvider } from '../../electron/main/services/llm/createProvider'
import { FakeLlmProvider } from '../../electron/main/services/llm/fake'
import {
  OpenAiCompatibleProvider,
  chatCompletionsUrl,
  providerErrorDetail,
} from '../../electron/main/services/llm/openai-compatible'
import { LlmError, parseRetryAfterMs } from '../../electron/main/services/llm/types'

const KEY = 'sk-super-secret-value'
const REQ = { system: 'sys', user: 'usr', maxTokens: 512 }

function stubFetch(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return vi.fn(async () =>
    ({
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => body,
    }) as unknown as Response,
  )
}

const reply = (content: string) => ({ choices: [{ message: { content } }] })

describe('chatCompletionsUrl', () => {
  it('补上 /chat/completions，尾斜杠无所谓', () => {
    expect(chatCompletionsUrl('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/chat/completions',
    )
    expect(chatCompletionsUrl('https://api.deepseek.com/v1///')).toBe(
      'https://api.deepseek.com/v1/chat/completions',
    )
  })

  it('用户直接贴完整端点时不重复拼接', () => {
    const full = 'https://api.moonshot.cn/v1/chat/completions'
    expect(chatCompletionsUrl(full)).toBe(full)
  })

  it('空地址报可读的错误，而不是让 fetch 去报 connect failed', () => {
    expect(() => chatCompletionsUrl('  ')).toThrow(LlmError)
  })
})

describe('OpenAiCompatibleProvider', () => {
  it('按 OpenAI 的形状发请求：Bearer key + 两条 message + json_object', async () => {
    const fetchImpl = stubFetch(reply('{"ok":true}'))
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      KEY,
      fetchImpl,
    )

    expect(await provider.complete(REQ)).toBe('{"ok":true}')

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions')
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`)

    const body = JSON.parse(init.body as string)
    expect(body.model).toBe('deepseek-chat')
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ])
  })

  /**
   * 回归测试。真机上补标点 100% 失败、8 块全军覆没，根因就在这一行：
   * `response_format: json_object` 原先是写死的，而 OpenAI 规定
   * **开了 JSON 模式，messages 里就必须出现 "json" 这个词**，否则整个请求 400。
   * 补标点要的是纯文本、提示词又全是中文 —— 永远打不通。
   *
   * 离线测试一辈子碰不到它：FakeLlmProvider 根本不发 HTTP 请求，
   * 请求体长什么样它不关心。所以这条必须钉在真实 provider 上。
   */
  it('要纯文本时不带 response_format —— 带上去 OpenAI 会直接 400', async () => {
    const fetchImpl = stubFetch(reply('Hello there.'))
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
      KEY,
      fetchImpl,
    )

    await provider.complete({ ...REQ, format: 'text' })

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(body).not.toHaveProperty('response_format')
  })

  it('不指定格式时仍然是 JSON 模式（查词那条路的行为不变）', async () => {
    const fetchImpl = stubFetch(reply('{"ok":true}'))
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
      KEY,
      fetchImpl,
    )

    await provider.complete(REQ)

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string).response_format).toEqual({ type: 'json_object' })
  })

  /**
   * 原来只说"HTTP 400，检查模型名与接口地址"——而模型名和地址完全正确，
   * 真正的原因（json 模式的前提没满足）被整段吞掉了。
   * 供应商自己写的那句话必须透出来，否则一个 400 能查半天。
   */
  it('把供应商自己的报错说明透出来，排查才有得看', async () => {
    const detail = "'messages' must contain the word 'json' in some form"
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: 'https://x/v1', model: 'm' },
      KEY,
      stubFetch({ error: { message: detail } }, { ok: false, status: 400 }),
    )

    await expect(provider.complete(REQ)).rejects.toThrow(detail)
  })

  it('HTTP 状态码映射成结构化错误码', async () => {
    const cases: Array<[number, string]> = [
      [401, 'LLM_AUTH'],
      [403, 'LLM_AUTH'],
      [429, 'LLM_RATE_LIMIT'],
      [503, 'LLM_NETWORK'],
      [400, 'UNKNOWN'],
    ]
    for (const [status, code] of cases) {
      const provider = new OpenAiCompatibleProvider(
        { baseUrl: 'https://x/v1', model: 'm' },
        KEY,
        stubFetch({}, { ok: false, status }),
      )
      await expect(provider.complete(REQ)).rejects.toMatchObject({ code })
    }
  })

  /**
   * 安全红线：供应商的错误里经常回显请求头。
   * 这条测试盯着"错误信息里不能出现 key"这个不变量——它一旦破了，
   * key 会顺着界面和日志漏出去，而且没人会注意到。
   */
  it('任何失败路径的错误信息里都不出现 key', async () => {
    const leaky = vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED, authorization: Bearer ${KEY}`)
    })
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: 'https://x/v1', model: 'm' },
      KEY,
      leaky as unknown as typeof fetch,
    )

    await expect(provider.complete(REQ)).rejects.toSatisfy((e: unknown) => {
      const text = `${(e as Error).message}${(e as Error).stack ?? ''}`
      return e instanceof LlmError && !text.includes(KEY)
    })
  })

  it('返回空内容时报 LLM_BAD_OUTPUT，好让上层重试一次', async () => {
    const provider = new OpenAiCompatibleProvider(
      { baseUrl: 'https://x/v1', model: 'm' },
      KEY,
      stubFetch(reply('   ')),
    )
    await expect(provider.complete(REQ)).rejects.toMatchObject({ code: 'LLM_BAD_OUTPUT' })
  })
})

describe('createLlmProvider', () => {
  const base = { provider: 'openai-compatible' as const, baseUrl: 'https://x/v1', model: 'm' }

  it('按配置挑实现，不写死成任何一家', () => {
    expect(createLlmProvider(base, KEY, {})).toBeInstanceOf(OpenAiCompatibleProvider)
    // anthropic 分支只断言"不是兼容模式那个实现"，避免真去构造 SDK 客户端
    expect(
      createLlmProvider({ ...base, provider: 'anthropic', model: 'claude-opus-5' }, KEY, {}).kind,
    ).toBe('anthropic')
  })

  it('缺 key / 缺模型名 / 缺地址都报 NO_LLM_KEY，提示怎么补', () => {
    expect(() => createLlmProvider(base, null, {})).toThrow(LlmError)
    expect(() => createLlmProvider({ ...base, model: ' ' }, KEY, {})).toThrow(LlmError)
    expect(() => createLlmProvider({ ...base, baseUrl: '' }, KEY, {})).toThrow(LlmError)

    try {
      createLlmProvider(base, null, {})
    } catch (e) {
      expect((e as LlmError).code).toBe('NO_LLM_KEY')
    }
  })

  it('只有设了 SHADOW_FAKE_LLM 才会拿到替身；正常运行永远走真货', () => {
    expect(createLlmProvider(base, KEY, { SHADOW_FAKE_LLM: '1' })).toBeInstanceOf(FakeLlmProvider)
    expect(createLlmProvider(base, KEY, { SHADOW_FAKE_LLM: '0' })).toBeInstanceOf(
      OpenAiCompatibleProvider,
    )
    expect(createLlmProvider(base, KEY, {})).toBeInstanceOf(OpenAiCompatibleProvider)
  })

  it('替身模式下没配 key 也能跑——E2E 就是靠这个离线验证整条链路', () => {
    expect(createLlmProvider({ ...base, model: '' }, null, { SHADOW_FAKE_LLM: 'ok' })).toBeInstanceOf(
      FakeLlmProvider,
    )
  })
})

describe('providerErrorDetail', () => {
  it('取出供应商的说明', () => {
    expect(providerErrorDetail({ error: { message: '  model not found  ' } })).toBe(
      'model not found',
    )
  })

  it('没有结构化说明时返回 null，不去猜', () => {
    expect(providerErrorDetail(null)).toBeNull()
    expect(providerErrorDetail({ error: {} })).toBeNull()
    expect(providerErrorDetail('<html>502 Bad Gateway</html>')).toBeNull()
  })

  /**
   * 有些网关会把请求原样回显进错误里。只取 error.message 已经挡掉了大部分，
   * 但这一层必须再抹一遍——key 进日志是不可逆的。
   */
  it('像密钥的片段一律抹掉', () => {
    const out = providerErrorDetail({
      error: { message: `bad request with sk-super-secret-value in header` },
    })
    expect(out).not.toContain('sk-super-secret-value')
    expect(out).toContain('<redacted>')
  })

  it('太长的说明会截断，不让它撑爆界面', () => {
    const out = providerErrorDetail({ error: { message: 'x'.repeat(1000) } })
    expect(out!.length).toBe(300)
  })
})

/**
 * 429 的**两种**含义（v2-M0 §2.4）。
 *
 * 2026-10-02 真机上，长视频补标点时 OpenAI 回了 429，而当时 `LLM_RATE_LIMIT`
 * 被当成致命错误，一块 429 就把整篇标点放弃了。但 429 其实有两种，
 * 处理方式完全相反——这一组就是把它们分开。
 */
describe('parseRetryAfterMs', () => {
  const headers = (h: Record<string, string>) => ({
    get: (name: string) => h[name.toLowerCase()] ?? null,
  })

  /**
   * **单位必须分清**：同样是 `398`，带 `-ms` 是 0.4 秒，不带是 6.6 分钟。
   * 搞反了一个是狂轰滥炸、一个是干等，而且都不报错。
   */
  it('retry-after-ms 是毫秒', () => {
    expect(parseRetryAfterMs(headers({ 'retry-after-ms': '398' }))).toBe(398)
  })

  it('retry-after 是秒', () => {
    expect(parseRetryAfterMs(headers({ 'retry-after': '20' }))).toBe(20_000)
  })

  it('两个都有时以毫秒那个为准（它更精确）', () => {
    expect(parseRetryAfterMs(headers({ 'retry-after-ms': '398', 'retry-after': '20' }))).toBe(398)
  })

  /** OpenAI 的 429 正文里就带这句，头没给时还能从它捞到 */
  it.each([
    ['398ms', 398],
    ['1.2s', 1200],
    ['20s', 20_000],
    ['2m', 120_000],
  ])('从错误文本里的 "try again in %s" 解析出 %s ms', (text, expected) => {
    const message = `Rate limit reached for gpt-4o. Please try again in ${text}. Visit...`
    expect(parseRetryAfterMs(null, message)).toBe(expected)
  })

  it.each([
    ['什么都没有', null, ''],
    ['头是垃圾', { get: () => 'soon' }, ''],
    ['负数', { get: () => '-5' }, ''],
    ['文本里没有那句话', null, 'Rate limit reached. Slow down.'],
  ])('%s 时返回 undefined，让上层自己退避', (_label, h, msg) => {
    expect(parseRetryAfterMs(h as never, msg)).toBeUndefined()
  })
})

describe('OpenAiCompatibleProvider · 429 的两种含义', () => {
  const provider = (body: unknown, headers: Record<string, string> = {}) =>
    new OpenAiCompatibleProvider({ baseUrl: 'https://x/v1', model: 'm' }, KEY, vi.fn(async () => ({
      ok: false,
      status: 429,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      json: async () => body,
    })) as unknown as typeof fetch)

  it('insufficient_quota → LLM_QUOTA，立刻放弃', async () => {
    const p = provider({ error: { code: 'insufficient_quota', message: 'You exceeded your quota' } })
    await expect(p.complete(REQ)).rejects.toMatchObject({ code: 'LLM_QUOTA' })
  })

  it('rate_limit_exceeded → LLM_RATE_LIMIT，并带上该等多久', async () => {
    const p = provider(
      { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 398ms.' } },
      { 'retry-after-ms': '398' },
    )
    await expect(p.complete(REQ)).rejects.toMatchObject({
      code: 'LLM_RATE_LIMIT',
      retryAfterMs: 398,
    })
  })

  /**
   * 别家兼容服务的 429 未必带 code。**认不出就按可重试处理**——
   * 两个方向的代价不对称：把可恢复的限流当死局，用户整篇标点白丢；
   * 把死局当限流，最多白等到总额度上限（60 秒）然后照常回退。
   */
  it('认不出种类时默认按可重试的限流处理', async () => {
    const p = provider({ error: { message: '请求过于频繁' } })
    await expect(p.complete(REQ)).rejects.toMatchObject({ code: 'LLM_RATE_LIMIT' })
  })

  it('头里没给等待时间时 retryAfterMs 为 undefined，由上层退避', async () => {
    const p = provider({ error: { code: 'rate_limit_exceeded', message: 'slow down' } })
    await expect(p.complete(REQ)).rejects.toMatchObject({
      code: 'LLM_RATE_LIMIT',
      retryAfterMs: undefined,
    })
  })

  /** 限流文案里绝不能出现 key，也不该把供应商的原文整段抄出来 */
  it('文案是我们自己的话，不透传供应商原文', async () => {
    const p = provider({ error: { code: 'rate_limit_exceeded', message: `token ${KEY} blocked` } })
    await expect(p.complete(REQ)).rejects.toMatchObject({
      message: expect.not.stringContaining(KEY) as unknown as string,
    })
  })
})
