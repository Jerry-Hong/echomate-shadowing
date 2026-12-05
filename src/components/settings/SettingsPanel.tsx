import { useEffect, useState } from 'react'
import { OPENAI_COMPATIBLE_PRESETS, RECOMMENDED_OPENAI_MODEL } from '@shared/llm-presets'
import type { LlmProviderKind, LlmSettingsView } from '@shared/types'
import { AudioSettings } from './AudioSettings'
import { AboutMeSettings } from './AboutMeSettings'
import { ExplainSettings } from './ExplainSettings'
import { RecordSettings } from './RecordSettings'
import { ReviewSettings } from './ReviewSettings'
import { SegmentSettings } from './SegmentSettings'
import { VadSettings } from './VadSettings'

/**
 * 设置页的外壳 + LLM 供应商那一组（TDD ADR-5）。
 *
 * v2-M5 §7.1 第 9 条把这一页拆开了（原来 781 行，是全项目最大的组件）。
 * **只拆代码，界面和 testid 一个字没动**——拆的是"读这一页要在脑子里
 * 同时装下五组互不相干的设置"这件事，不是它长什么样。
 *
 * 分法按**各自独立的那条通道**来，不是按长度切：
 *   · 这个文件      settings:get / settings:save（LLM 供应商 + key）
 *   · AboutMeSettings  lookup:aboutMe:get / set（「关于我」，v2.1-M4-4）
 *   · ExplainSettings  explain:count / explain:clear（AI 解词记录，v2.1-M3-5）
 *   · SegmentSettings  shadow:getConfig 的 pauseMs
 *   · VadSettings      shadow:getConfig 的 vad 那一组
 *   · RecordSettings   shadow:getConfig 的 record + recording:usage / clear
 *   · ReviewSettings   review:getConfig
 * 每个文件只认自己那条通道和自己那个 store，互相之间不传 props。
 *
 * 安全上的两件事，界面必须做到：
 *   1. key 输入框永远是空的——它只往主进程送，不从主进程回。
 *      界面只显示「已配置 / 来自环境变量 / 未配置」。
 *   2. 本机安全存储不可用时，明说拒绝落盘，让用户改用环境变量，
 *      而不是偷偷存个明文文件。
 */

const KEY_SOURCE_LABEL: Record<LlmSettingsView['keySource'], string> = {
  stored: '已配置（本机加密存储）',
  env: '来自环境变量',
  none: '未配置',
}

export function SettingsPanel({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<LlmSettingsView | null>(null)
  const [provider, setProvider] = useState<LlmProviderKind>('openai-compatible')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void window.api.getSettings().then((res) => {
      if (!res.ok) {
        setMessage({ ok: false, text: res.error.message })
        return
      }
      setView(res.settings)
      setProvider(res.settings.provider)
      setBaseUrl(res.settings.baseUrl)
      setModel(res.settings.model)
    })
  }, [])

  const switchProvider = (next: LlmProviderKind) => {
    setProvider(next)
    // Anthropic 原生模式不需要填地址，给个默认模型省得从零开始猜
    if (next === 'anthropic' && !model.trim()) setModel('claude-opus-5')
  }

  const save = async () => {
    setBusy(true)
    setMessage(null)
    const res = await window.api.saveSettings({
      provider,
      baseUrl,
      model,
      // 留空 = 不动已存的 key。想清除请点「清除 key」。
      ...(apiKey ? { apiKey } : {}),
    })
    setBusy(false)
    if (!res.ok) {
      setMessage({ ok: false, text: res.error.message })
      return
    }
    setView(res.settings)
    setApiKey('')
    setMessage({ ok: true, text: '已保存。' })
  }

  const clearKey = async () => {
    setBusy(true)
    const res = await window.api.saveSettings({ provider, baseUrl, model, apiKey: '' })
    setBusy(false)
    if (res.ok) {
      setView(res.settings)
      setMessage({ ok: true, text: '已清除本机存储的 key。' })
    }
  }

  const probe = async () => {
    setBusy(true)
    setMessage(null)
    const res = await window.api.probeLlm()
    setBusy(false)
    setMessage(
      res.ok
        ? { ok: true, text: `连接成功：${res.model} 有回应。` }
        : { ok: false, text: `${res.error.message} [${res.error.code}]` },
    )
  }

  return (
    <section className="settings" data-testid="settings-panel" data-provider={provider}>
      <header className="settings-head">
        {/* 早先只有 LLM 一组，标题就直接写死成「LLM 供应商」了。
            现在跟读断句和复习也在这一页，标题得退回去一级。 */}
        <h2>设置</h2>
        <button type="button" className="badge" data-testid="settings-close" onClick={onClose}>
          关闭
        </button>
      </header>

      <h3 className="group-head">LLM 供应商</h3>

      <div className="field">
        <span className="label">供应商</span>
        <div className="radios">
          <label>
            <input
              type="radio"
              name="provider"
              data-testid="provider-openai"
              checked={provider === 'openai-compatible'}
              onChange={() => switchProvider('openai-compatible')}
            />
            OpenAI 兼容（OpenAI / 通义千问 / DeepSeek / Kimi…）
          </label>
          <label>
            <input
              type="radio"
              name="provider"
              data-testid="provider-anthropic"
              checked={provider === 'anthropic'}
              onChange={() => switchProvider('anthropic')}
            />
            Anthropic 原生
          </label>
        </div>
      </div>

      {provider === 'openai-compatible' && (
        <>
          <div className="field">
            <span className="label">接口地址</span>
            <input
              type="text"
              data-testid="base-url-input"
              placeholder="https://api.openai.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>
          <div className="presets" data-testid="presets">
            {OPENAI_COMPATIBLE_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                className="badge"
                data-testid={`preset-${p.label}`}
                onClick={() => {
                  setBaseUrl(p.baseUrl)
                  setModel(p.model)
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
        </>
      )}

      <div className="field">
        <span className="label">模型名</span>
        <input
          type="text"
          data-testid="model-input"
          // OpenAI 兼容模式的占位提示和「OpenAI」预设共用一个常量（v2.1-M4-7），免得两处各写一个、漂开
          placeholder={provider === 'anthropic' ? 'claude-opus-5' : RECOMMENDED_OPENAI_MODEL}
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
      </div>

      <div className="field">
        <span className="label">API key</span>
        <input
          type="password"
          data-testid="api-key-input"
          placeholder={view?.keySource === 'none' ? '粘贴你的 key' : '留空则不修改已配置的 key'}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </div>

      <p className="key-status" data-testid="key-status" data-source={view?.keySource ?? ''}>
        当前 key：{view ? KEY_SOURCE_LABEL[view.keySource] : '读取中…'}
        {view && !view.secureStorage && (
          <span className="alert inline" data-testid="no-secure-storage">
            本机安全存储不可用，key 不会落盘。请改用环境变量 SHADOW_LLM_API_KEY。
          </span>
        )}
      </p>

      {/*
        跟读和复习设置都**走各自独立的通道**（shadow:getConfig 与 review:getConfig 那两组），
        不塞进 settings:get/save。塞进去就得改那两条的返回形状，而设置页和一整组查词 E2E
        都压在它们上面——为了少一个通道去动一条已经稳定的契约，不划算。
      */}
      {/*
        AI 解词记录（v2.1-M3-5）。紧跟在 LLM 那一组后面：它说的正是
        "用这个供应商生成的东西存在哪、怎么清"，隔开放会让人找不到。
      */}
      {/*
        「关于我」（v2.1-M4-4）排在「AI 解词记录」前面、紧跟 LLM 那一组：
        它说的正是"会随解词发给上面这个供应商的东西"，隐私说明里那句「上面配置的
        LLM 服务商」指的就是 LLM 那一组——隔开了这句话就指不到东西。
      */}
      <AboutMeSettings />
      <ExplainSettings />
      <SegmentSettings />
      <VadSettings />
      <RecordSettings />
      <AudioSettings />
      <ReviewSettings />

      <footer className="settings-foot">
        <button type="button" data-testid="settings-save" disabled={busy} onClick={() => void save()}>
          保存
        </button>
        <button type="button" data-testid="settings-probe" disabled={busy} onClick={() => void probe()}>
          测试连接
        </button>
        <button
          type="button"
          className="danger"
          data-testid="settings-clear-key"
          disabled={busy || view?.keySource !== 'stored'}
          onClick={() => void clearKey()}
        >
          清除 key
        </button>
      </footer>

      {message && (
        <p
          className={message.ok ? 'ok-line' : 'alert'}
          data-testid="settings-message"
          data-ok={message.ok}
          role={message.ok ? undefined : 'alert'}
        >
          {message.text}
        </p>
      )}

      <p className="muted hint">
        key 只存在本机（macOS 走钥匙串加密），不会同步、不会写进日志，也永远不会回传到这个界面。
        也可以用环境变量配置：SHADOW_LLM_PROVIDER / SHADOW_LLM_BASE_URL / SHADOW_LLM_MODEL /
        SHADOW_LLM_API_KEY。
      </p>
    </section>
  )
}
