import type { LlmProviderKind, LlmSettings } from '@shared/types'

/**
 * BYOK 配置的解析与合并。
 *
 * 优先级：**本机存的设置 > 环境变量 > 默认值**。
 * 这么定是为了两头都不难受：
 *   - 用户在设置页填过什么，就一定用什么，不会被某个忘了 unset 的环境变量顶掉；
 *   - E2E / smoke 用的是全新的 userData 目录（什么都没存），于是环境变量自然生效，
 *     测试不需要先去点一遍设置页。
 */

export const DEFAULT_LLM_SETTINGS: LlmSettings = {
  provider: 'openai-compatible',
  baseUrl: '',
  model: '',
}

export function isProviderKind(v: unknown): v is LlmProviderKind {
  return v === 'openai-compatible' || v === 'anthropic'
}

type Env = Record<string, string | undefined>

/** 合并出最终要用的供应商配置（不含 key） */
export function resolveLlmSettings(stored: Partial<LlmSettings>, env: Env = process.env): LlmSettings {
  const envProvider = isProviderKind(env.SHADOW_LLM_PROVIDER) ? env.SHADOW_LLM_PROVIDER : undefined

  const provider = isProviderKind(stored.provider)
    ? stored.provider
    : (envProvider ?? DEFAULT_LLM_SETTINGS.provider)

  const pick = (s: string | undefined, e: string | undefined, d: string) =>
    (s?.trim() ? s.trim() : e?.trim() ? e.trim() : d)

  return {
    provider,
    baseUrl: pick(stored.baseUrl, env.SHADOW_LLM_BASE_URL, DEFAULT_LLM_SETTINGS.baseUrl),
    model: pick(stored.model, env.SHADOW_LLM_MODEL, DEFAULT_LLM_SETTINGS.model),
  }
}

/**
 * key 从哪儿来。
 *
 * ⚠️ 这个函数返回的字符串是密钥本身，调用方只准把它交给 provider，
 * 绝不能进日志、绝不能跨 IPC 回渲染进程。想告诉界面"配没配"用 keySource。
 */
export function resolveApiKey(
  provider: LlmProviderKind,
  storedKey: string | null,
  env: Env = process.env,
): { key: string | null; source: 'stored' | 'env' | 'none' } {
  if (storedKey?.trim()) return { key: storedKey.trim(), source: 'stored' }

  // 通用变量优先；没有再退回各家惯用的那个，这样已经配好环境的机器不用重配
  const fallback = provider === 'anthropic' ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY
  const fromEnv = env.SHADOW_LLM_API_KEY?.trim() || fallback?.trim()

  return fromEnv ? { key: fromEnv, source: 'env' } : { key: null, source: 'none' }
}
