import { PLAY_RATES } from '@shared/play-options'
import { usePlayerStore } from '../store/player'
import { SegGroup } from './SegGroup'
import { Switch } from './Switch'

const RATE_OPTIONS = PLAY_RATES.map((rate) => ({
  value: rate as number,
  label: `${rate}×`,
  testId: `opt-rate-${rate}`,
}))

/**
 * 播放选项（设计稿 Shadow，跟读控制正下方那一行）：单句循环、每句播完停下、速度。
 *
 * 三项都是"这一遍怎么播"，随手就要改，所以摆在跟读控制旁边而不是收进设置；
 * 改了就记住（存进跟读配置），下次打开还是这样。
 * 两个开关怎么组合不在这里判断——见 shared/play-options.ts。
 *
 * 速度显示的是播放器**此刻真正的**速度：用户在原生齿轮里选了三档之外的值时，
 * 分段选择一项都不选中，而不是假装还停在上次那一档。
 */
export function PlayOptions() {
  const options = usePlayerStore((s) => s.playOptions)
  const rate = usePlayerStore((s) => s.rate)
  const setPlayOption = usePlayerStore((s) => s.setPlayOption)

  return (
    <div className="ep-play-options" role="group" aria-label="播放选项" data-testid="play-options">
      <span className="ep-play-option">
        <Switch
          id="opt-loop"
          testId="opt-loop"
          size="small"
          on={options.loop}
          onToggle={() => void setPlayOption({ loop: !options.loop })}
        />
        <label htmlFor="opt-loop">单句循环</label>
      </span>
      <span className="ep-play-option">
        <Switch
          id="opt-pause"
          testId="opt-pause"
          size="small"
          on={options.pauseAtEnd}
          onToggle={() => void setPlayOption({ pauseAtEnd: !options.pauseAtEnd })}
        />
        <label htmlFor="opt-pause">每句播完停下</label>
      </span>
      <span className="ep-play-option">
        <span>速度</span>
        <SegGroup
          label="播放速度"
          testId="opt-rate"
          size="small"
          options={RATE_OPTIONS}
          value={rate}
          onPick={(value) => void setPlayOption({ rate: value })}
        />
      </span>
    </div>
  )
}
