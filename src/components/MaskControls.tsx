import { MASK_MODES, MASK_MODE_LABEL, MASK_RATIOS } from '@shared/mask-config'
import { useCaptionsStore } from '../store/captions'
import { useMaskStore } from '../store/mask'

/**
 * 字幕遮盖控件（v2-M2 §4B.1，v2-M5 换成分段控件）。
 *
 * 三种模式的区别只在**揭不揭开**，比例管的是**遮多少**——
 * 所以「始终遮盖」不叫「全部遮盖」：后者容易被读成"和 100% 是一回事"。
 *
 * v2-M5：两组按钮从各自独立的胶囊徽章换成**两个分段控件**（交接包 6a）。
 * 徽章那种画法里，三个模式和两档比例长得完全一样、彼此平级，
 * 看不出"这三个里选一个、那两个里选一个"；分段控件的外框把这件事画了出来。
 * testid 和 data-on 一个字没动。
 */
export function MaskControls() {
  const mode = useMaskStore((s) => s.mode)
  const ratio = useMaskStore((s) => s.ratio)
  const setMode = useMaskStore((s) => s.setMode)
  const setRatio = useMaskStore((s) => s.setRatio)

  /**
   * 还没有字幕时整行置灰（交接包 01 号状态）。
   *
   * **不是不渲染**：这一行告诉用户"这里能遮字幕"，加载之前就该看得见。
   * 但这时候点它没有任何意义——没有字幕可遮，用户点完会以为坏了。
   */
  const noCaptions = useCaptionsStore((s) => s.units.length === 0)

  // 选「不遮盖」时比例不起作用，置灰（§4B.1）
  const ratioDisabled = noCaptions || mode === 'none'

  return (
    <div
      className="mask-bar"
      data-testid="mask-bar"
      data-mode={mode}
      data-ratio={ratio}
      data-idle={noCaptions}
    >
      <span className="mask-label" data-dim={noCaptions}>
        字幕遮盖
      </span>

      <div className="seg" data-dim={noCaptions} role="group" aria-label="字幕遮盖模式">
        {MASK_MODES.map((m) => (
          <button
            key={m}
            type="button"
            className={`seg-btn ${mode === m ? 'on' : ''}`}
            data-testid={`mask-mode-${m}`}
            data-on={mode === m}
            disabled={noCaptions}
            onClick={() => void setMode(m)}
            title={
              m === 'none'
                ? '全文正常显示'
                : m === 'all'
                  ? '遮住的词一直不揭开，想看答案就切回「不遮盖」'
                  : '一句听完（跟读模式下是跟读完）就揭开这一句'
            }
          >
            {MASK_MODE_LABEL[m]}
          </button>
        ))}
      </div>

      <span className="mask-label" data-dim={ratioDisabled}>
        比例
      </span>

      <div className="seg" data-dim={ratioDisabled} role="group" aria-label="遮盖比例">
        {MASK_RATIOS.map((r) => (
          <button
            key={r}
            type="button"
            className={`seg-btn ${!ratioDisabled && ratio === r ? 'on' : ''}`}
            data-testid={`mask-ratio-${r}`}
            data-on={ratio === r}
            disabled={ratioDisabled}
            onClick={() => void setRatio(r)}
            title={r === 100 ? '整句每个词都遮住' : '随机遮一半的词'}
          >
            {r}%
          </button>
        ))}
      </div>
    </div>
  )
}
