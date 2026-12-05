import { useEffect } from 'react'
import {
  DEFAULT_VAD_CONFIG,
  isDefaultVadConfig,
  VAD_LABEL,
  VAD_LIMITS,
  VAD_REDEMPTION_MS,
  type VadKnob,
} from '@shared/vad-config'
import { usePlayerStore } from '../../store/player'

/**
 * 自动跟读（VAD）的参数（v1 TDD §3.4）。
 *
 * 总开关在跟读栏上也有一个——同一份 `shadow.vad.enabled`，两处都能开关。
 * 放两处不是重复：开关本身属于设置，但"我现在想不想让它自动"是跟读当下的决定，
 * 逼用户为此翻到设置页去点一下，这个开关就不会有人用。
 *
 * 三个旋钮都走 usePlayerStore，不像断句那组自己管一份本地状态：
 * 引擎正跑着的时候改灵敏度必须**当场生效**，而引擎挂在那个 store 上。
 * 各存一份的话，界面显示新值、模型还按旧值判——和 shadow-config 注释里
 * 那个"界面 2000ms、实际 1500ms"是同一类问题。
 */
export function VadSettings() {
  const vad = usePlayerStore((s) => s.vad)
  const vadStatus = usePlayerStore((s) => s.vadStatus)
  const vadError = usePlayerStore((s) => s.vadError)
  const loadShadowConfig = usePlayerStore((s) => s.loadShadowConfig)
  const setAutoShadow = usePlayerStore((s) => s.setAutoShadow)
  const setVadConfig = usePlayerStore((s) => s.setVadConfig)

  // 只读、不写。理由和 SegmentSettings 第 1 条一样
  useEffect(() => {
    void loadShadowConfig()
  }, [loadShadowConfig])

  const FIELDS: Array<{ key: VadKnob; format: (v: number) => string; hint: string }> = [
    {
      key: 'silenceMs',
      format: (v) => `${(v / 1000).toFixed(1)} 秒`,
      hint:
        `你停下之后要静这么久，才算"这句读完了"。这是「总」时长：` +
        `其中前 ${VAD_REDEMPTION_MS} ms 是语音模型确认你真的停了所需的时间。` +
        '调小 = 衔接更紧但句中换气也可能被当成读完；调大 = 更稳但每句之间会明显等一下。',
    },
    {
      key: 'speechTimeoutMs',
      format: (v) => `${Math.round(v / 1000)} 秒`,
      hint:
        '停下来等你开口，等这么久还没听到就不等了，退回手动（按空格继续）。' +
        '有它是为了人离开电脑时应用不会停在那儿等一个永远不会来的跟读。',
    },
    {
      key: 'sensitivity',
      format: (v) => `${v}`,
      hint:
        '多小的声音算"有人在说话"。调高 = 轻声也听得见，但空调声、键盘声更容易被当成你在读；' +
        '调低 = 抗噪更好，但得说得响一点。嘈杂环境建议先戴耳机再调这个。',
    },
  ]

  return (
    <section
      className="settings-group"
      data-testid="vad-settings"
      data-enabled={vad.enabled}
      data-status={vadStatus}
      data-silence-ms={vad.silenceMs}
      data-speech-timeout-ms={vad.speechTimeoutMs}
      data-sensitivity={vad.sensitivity}
    >
      <h3>自动跟读</h3>

      <span className="row">
        <button
          type="button"
          className={`badge toggle ${vad.enabled ? 'on' : ''}`}
          data-testid="vad-enabled"
          data-on={vad.enabled}
          onClick={() => void setAutoShadow(!vad.enabled)}
        >
          {vad.enabled ? '已开启 ✓' : '开启自动跟读'}
        </button>
        {/*
          ⚠️ 这句话以前是"音频不上传、**不落盘**"。v2-M4 加了跟读录音之后，
          "不落盘"只在录音关着时才成立——而同一页上就有那个开关。
          所以这里只说**自动跟读自己**做的事（判定、不上传），
          "存不存"由下面那一组自己说清楚（§6.5）。
        */}
        <span className="muted hint">
          开启时会请求麦克风权限。语音判定全在本机跑，音频不上传。
        </span>
      </span>

      {vad.enabled && vadError && (
        <p className="alert" data-testid="vad-settings-error" role="alert">
          {vadError}
        </p>
      )}

      {FIELDS.map(({ key, format, hint }) => (
        <div key={key}>
          <label>
            <span className="knob-label">{VAD_LABEL[key]}</span>
            <input
              type="range"
              data-testid={`vad-${key}`}
              min={VAD_LIMITS[key].min}
              max={VAD_LIMITS[key].max}
              step={VAD_LIMITS[key].step}
              value={vad[key]}
              onChange={(e) => void setVadConfig({ [key]: Number(e.target.value) })}
            />
            <output data-testid={`vad-${key}-value`}>{format(vad[key])}</output>
          </label>
          <p className="muted hint">{hint}</p>
        </div>
      ))}

      <span className="row">
        <button
          type="button"
          className="badge"
          data-testid="vad-reset"
          disabled={isDefaultVadConfig(vad)}
          onClick={() =>
            void setVadConfig({
              silenceMs: DEFAULT_VAD_CONFIG.silenceMs,
              speechTimeoutMs: DEFAULT_VAD_CONFIG.speechTimeoutMs,
              sensitivity: DEFAULT_VAD_CONFIG.sensitivity,
            })
          }
        >
          恢复默认
        </button>
      </span>

      <p className="muted hint">
        改完立刻生效，不用关掉再打开。任何时候都可以按空格自己继续或点「重复本句」——
        自动跟读只是替你按了一下「继续」，不会把手动控制拿走。
      </p>
    </section>
  )
}
