import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { PLAY_RATES } from '@shared/play-options'
import { useModalFocus } from '../hooks/useModalFocus'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import { usePlayerStore } from '../store/player'
import { useUiStore } from '../store/ui'
import { SegGroup } from './SegGroup'
import { Switch } from './Switch'

const RATE_OPTIONS = PLAY_RATES.map((rate) => ({
  value: rate as number,
  label: `${rate}×`,
  testId: `opt-rate-${rate}`,
}))

/** 浮层和入口之间的缝（像素）。和 play.css 里 `.ep-popt` 的 8px 是同一个数 */
const GAP = 8
/** 浮层离左栏上下边缘至少留这么多（像素） */
const EDGE = 12

/** 浮层朝哪边开、最高多高 */
interface Placement {
  side: 'below' | 'above'
  maxHeight: number
}

/**
 * 「播放选项」（设计稿 PopPlay）：跟读控制状态行最右边的入口 + 点开的小浮层。
 * 里面是单句循环、每句播完停下、速度。
 *
 * 这三项是偶尔才调的。常驻在按钮下面会分散注意力，所以收起来，
 * 跟读控制只留每一句都要按的键。改了就记住（存进跟读配置），下次打开还是这样。
 * 不打开也知道现在是什么玩法：状态行会写「单句循环中」「连续播放中」。
 *
 * 开没开记在界面 store 里：它和字幕栏的「遮盖选项」同一时间只开一个。
 */
export function PlayOptions() {
  const open = useUiStore((s) => s.popover === 'play')
  const togglePopover = useUiStore((s) => s.togglePopover)
  const closePopover = useUiStore((s) => s.closePopover)
  const triggerRef = useRef<HTMLButtonElement>(null)

  return (
    <span className="ep-popt-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="ep-link"
        data-testid="play-options-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => togglePopover('play')}
      >
        播放选项
      </button>
      {open && <PlayOptionsPopover triggerRef={triggerRef} onClose={closePopover} />}
    </span>
  )
}

/**
 * 浮层本身。两个开关怎么组合不在这里判断——见 shared/play-options.ts。
 *
 * 速度显示的是播放器**此刻真正的**速度：用户在原生齿轮里选了三档之外的值时，
 * 分段选择一项都不选中，而不是假装还停在上次那一档。
 */
function PlayOptionsPopover({
  triggerRef,
  onClose,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const options = usePlayerStore((s) => s.playOptions)
  const rate = usePlayerStore((s) => s.rate)
  const setPlayOption = usePlayerStore((s) => s.setPlayOption)

  const ref = useRef<HTMLDivElement>(null)
  // 点外面 / 按 Esc / 点视频关掉；Tab 在浮层里转，关掉后焦点回到入口。和「遮盖选项」同一套
  usePopoverDismiss(ref, triggerRef, onClose)
  useModalFocus(true, ref, triggerRef)

  /*
    朝哪边开要量了才知道。设计稿画的是从入口下方弹出，但跟读控制贴着窗口底部，
    视频又会把多出来的高度全拿走——入口下面通常只剩两百来像素，装不下三组。
    所以：下面装得下就朝下；装不下就朝上开（盖在视频的右下角上，入口上面总是够高）；
    两边都装不下时挑高的那一边，在浮层自己里面滚。
    上下的边界是左栏（它自己带滚动，伸出去会被裁掉或者撑出滚动条）。
  */
  const [placement, setPlacement] = useState<Placement | null>(null)
  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current
      const trigger = triggerRef.current
      if (!el || !trigger) return
      const t = trigger.getBoundingClientRect()
      const column = el.closest('.ep-play-main')?.getBoundingClientRect()
      const top = Math.max(0, column?.top ?? 0)
      const bottom = Math.min(window.innerHeight, column?.bottom ?? window.innerHeight)
      const below = Math.floor(bottom - t.bottom - GAP - EDGE)
      const above = Math.floor(t.top - top - GAP - EDGE)
      // scrollHeight 是内容的自然高度（不受 max-height 影响），再加上下两条边框
      const need = el.scrollHeight + 2
      const side = need <= below || below >= above ? 'below' : 'above'
      const maxHeight = side === 'below' ? below : above
      setPlacement((prev) => (prev?.side === side && prev.maxHeight === maxHeight ? prev : { side, maxHeight }))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [triggerRef])

  return (
    <div
      ref={ref}
      className="ep-options ep-popt"
      role="dialog"
      aria-label="播放选项"
      data-testid="play-options"
      data-side={placement?.side ?? 'below'}
      style={placement ? { maxHeight: `${placement.maxHeight}px` } : undefined}
    >
      <div className="ep-options-row">
        <label htmlFor="opt-loop" className="ep-options-row-title">
          单句循环
        </label>
        <Switch
          id="opt-loop"
          testId="opt-loop"
          size="small"
          on={options.loop}
          onToggle={() => void setPlayOption({ loop: !options.loop })}
        />
      </div>
      <p className="ep-options-note">这一句反复播，按 → 去下一句。</p>

      <div className="ep-options-row">
        <label htmlFor="opt-pause" className="ep-options-row-title">
          每句播完停下
        </label>
        <Switch
          id="opt-pause"
          testId="opt-pause"
          size="small"
          on={options.pauseAtEnd}
          onToggle={() => void setPlayOption({ pauseAtEnd: !options.pauseAtEnd })}
        />
      </div>
      <p className="ep-options-note">关掉就连续播放，适合先整体听一遍。</p>

      <div className="mask-group ep-popt-rate">
        <span className="mask-label">速度</span>
        <SegGroup
          label="播放速度"
          testId="opt-rate"
          options={RATE_OPTIONS}
          value={rate}
          onPick={(value) => void setPlayOption({ rate: value })}
        />
        <span className="mask-hint">和视频上齿轮里的速度是同一个。</span>
      </div>
    </div>
  )
}
