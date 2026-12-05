import { describe, expect, it } from 'vitest'
import { resolveApiKey, resolveLlmSettings } from '../../electron/main/services/llm/config'

/**
 * BYOK 配置的优先级：本机存的 > 环境变量 > 默认值。
 * 这条规则同时服务两件事——用户在设置页填的不会被环境变量顶掉，
 * 而全新 userData 的 E2E/smoke 里环境变量自然生效，不用先点一遍设置页。
 */

describe('resolveLlmSettings', () => {
  it('什么都没有时给出默认值（不预设成任何一家）', () => {
    expect(resolveLlmSettings({}, {})).toEqual({
      provider: 'openai-compatible',
      baseUrl: '',
      model: '',
    })
  })

  it('环境变量能完整配出一套供应商', () => {
    const s = resolveLlmSettings(
      {},
      {
        SHADOW_LLM_PROVIDER: 'anthropic',
        SHADOW_LLM_MODEL: 'claude-opus-5',
        SHADOW_LLM_BASE_URL: 'https://gw.example.com',
      },
    )
    expect(s).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-5',
      baseUrl: 'https://gw.example.com',
    })
  })

  it('存过的设置压过环境变量', () => {
    const s = resolveLlmSettings(
      { provider: 'openai-compatible', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' },
      { SHADOW_LLM_PROVIDER: 'anthropic', SHADOW_LLM_MODEL: 'claude-opus-5' },
    )
    expect(s.provider).toBe('openai-compatible')
    expect(s.model).toBe('deepseek-chat')
  })

  it('存了一半时，另一半仍由环境变量补上', () => {
    const s = resolveLlmSettings({ model: 'qwen-plus' }, { SHADOW_LLM_BASE_URL: 'https://env.example/v1' })
    expect(s.model).toBe('qwen-plus')
    expect(s.baseUrl).toBe('https://env.example/v1')
  })

  it('存的是空串等于没存，继续往下找', () => {
    const s = resolveLlmSettings({ model: '   ' }, { SHADOW_LLM_MODEL: 'gpt-4o-mini' })
    expect(s.model).toBe('gpt-4o-mini')
  })

  it('供应商值非法时忽略，不让脏数据决定走哪条实现', () => {
    expect(resolveLlmSettings({ provider: 'gemini' as never }, {}).provider).toBe('openai-compatible')
    expect(resolveLlmSettings({}, { SHADOW_LLM_PROVIDER: 'gemini' }).provider).toBe('openai-compatible')
  })
})

describe('resolveApiKey', () => {
  it('本机存的 key 优先', () => {
    expect(resolveApiKey('anthropic', 'sk-stored', { ANTHROPIC_API_KEY: 'sk-env' })).toEqual({
      key: 'sk-stored',
      source: 'stored',
    })
  })

  it('没存过就用通用环境变量', () => {
    expect(resolveApiKey('openai-compatible', null, { SHADOW_LLM_API_KEY: 'sk-shadow' })).toEqual({
      key: 'sk-shadow',
      source: 'env',
    })
  })

  it('退回各家惯用变量：anthropic 用 ANTHROPIC_API_KEY，兼容模式用 OPENAI_API_KEY', () => {
    expect(resolveApiKey('anthropic', null, { ANTHROPIC_API_KEY: 'sk-a' }).key).toBe('sk-a')
    expect(resolveApiKey('openai-compatible', null, { OPENAI_API_KEY: 'sk-o' }).key).toBe('sk-o')
    // 别串台：兼容模式不该去捡 Anthropic 的 key
    expect(resolveApiKey('openai-compatible', null, { ANTHROPIC_API_KEY: 'sk-a' }).key).toBeNull()
  })

  it('什么都没有时明确报 none，而不是空串', () => {
    expect(resolveApiKey('anthropic', null, {})).toEqual({ key: null, source: 'none' })
    expect(resolveApiKey('anthropic', '   ', {})).toEqual({ key: null, source: 'none' })
  })
})
