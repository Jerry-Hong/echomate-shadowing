import { useEffect, useRef, useState } from 'react'
import {
  DEFAULT_SHADOW_CONFIG,
  isDefaultShadowConfig,
  sanitizeShadowConfig,
  SHADOW_LABEL,
  SHADOW_LIMITS,
} from '@shared/shadow-config'
import type { ShadowConfig } from '@shared/types'
import { useCaptionsStore } from '../../store/captions'

/**
 * 跟读断句参数（TDD §7.2）。
 *
 * 三条硬约束：
 *
 * 1. **不在挂载时写库**。只读、不写。设置页一打开就往 settings 表写三行的话，
 *    "用户从没碰过这个旋钮"和"用户手动选了默认值"就再也分不出来了。
 *
 * 2. **回显用清洗后的值**，钳制逻辑来自 shared/shadow-config.ts，和主进程同一份。
 *    界面自己钳一套、主进程再钳一套的话，两边迟早对不上——
 *    表现是界面显示 2000ms、断句实际按 1500ms 跑，谁都发现不了。
 *
 * 3. **改完要说清楚下一步**。断句发生在抓字幕那一刻，改参数不会让正在看的
 *    视频当场重排。已经抓过的视频要回播放页点「重新加载」才会按新参数重切
 *    （服务层靠 segment_sig 认出来，不会重新联网抓字幕）。不写这句话的话，
 *    用户拖完滑块回去一看没变化，只会以为设置坏了。
 */
export function SegmentSettings() {
  // 当前正在看的视频。改完参数可以就地重切给用户看，不用让他自己回去点「加载」
  const url = useCaptionsStore((s) => s.url)
  const refetch = useCaptionsStore((s) => s.fetch)
  const [config, setConfig] = useState<ShadowConfig>(DEFAULT_SHADOW_CONFIG)
  // 拖滑块时 onChange 会连着触发很多次。用 ref 记住最新值，
  // 避免闭包里读到上一帧的 config 把刚改的另一个字段又覆盖回去。
  const latest = useRef(config)

  const apply = (next: ShadowConfig) => {
    latest.current = next
    setConfig(next)
  }

  useEffect(() => {
    void window.api.getShadowConfig().then(apply)
  }, [])

  const commit = (patch: Partial<ShadowConfig>) => {
    const next = sanitizeShadowConfig({ ...latest.current, ...patch })
    apply(next)
    void window.api.setShadowConfig(next)
  }

  const FIELDS: Array<{ key: keyof ShadowConfig; format: (v: number) => string; hint: string }> = [
    {
      key: 'pauseMs',
      format: (v) => `${v} ms`,
      hint:
        '多长的静音才算"这儿停了一下"。只在长句需要切开时用到——' +
        '调大 = 长句更少被切开，调小 = 更容易在小停顿处切。',
    },
  ]

  return (
    <section
      className="settings-group"
      data-testid="shadow-settings"
      data-pause-ms={config.pauseMs}
    >
      <h3>跟读断句</h3>

      {FIELDS.map(({ key, format, hint }) => (
        <div key={key}>
          <label>
            {/* 单独一个元素，好让 CSS 只给它固定宽度（见 .knob-label 那段注释） */}
            <span className="knob-label">{SHADOW_LABEL[key]}</span>
            <input
              type="range"
              data-testid={`shadow-${key}`}
              min={SHADOW_LIMITS[key].min}
              max={SHADOW_LIMITS[key].max}
              step={SHADOW_LIMITS[key].step}
              value={config[key]}
              onChange={(e) => commit({ [key]: Number(e.target.value) })}
            />
            <output data-testid={`shadow-${key}-value`}>{format(config[key])}</output>
          </label>
          <p className="muted hint">{hint}</p>
        </div>
      ))}

      <span className="row">
        <button
          type="button"
          className="badge"
          data-testid="shadow-reset"
          disabled={isDefaultShadowConfig(config)}
          onClick={() => commit(DEFAULT_SHADOW_CONFIG)}
        >
          恢复默认
        </button>
        {/*
          没有这个按钮的话，断句要等到下次「加载」才重算——用户拖完滑块
          回播放页一看没变化，只会以为设置坏了。这里直接把当前视频重跑一遍
          （命中缓存，不联网、不调模型），改完当场就能看见。
        */}
        {url !== '' && (
          <button
            type="button"
            className="badge"
            data-testid="shadow-apply"
            onClick={() => void refetch(url)}
          >
            按新参数重新断句
          </button>
        )}
      </span>

      <p className="muted hint" data-testid="shadow-apply-hint">
        已经抓过的视频只会按新参数重新断句，不会重新联网抓字幕，也不会再花一次钱补标点。
        没点这个按钮的话，下次「加载」时也会自动按新参数切。
        （断句主要靠标点，这个旋钮只影响"长句从哪儿切开"。）
      </p>
    </section>
  )
}
