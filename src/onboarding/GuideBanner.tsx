import { useLayoutEffect, useRef, useState } from 'react'
import { useOnboardingStore } from './store'
import type { GuideView } from './useGuide'

/**
 * 上手引导的横幅（设计稿 Guide1～5）：墨色实底的一条，紧贴在跟读按钮下面，
 * 顶上一个小三角指着这一步要按的那个按钮。
 *
 * 它是界面上**唯一没被锁住的"别的东西"**：「跳过引导」永远点得到。
 */
export function GuideBanner({ guide }: { guide: GuideView }) {
  const skip = useOnboardingStore((s) => s.skip)
  const finishToHome = useOnboardingStore((s) => s.finishToHome)
  const finishStay = useOnboardingStore((s) => s.finishStay)
  const replaying = useOnboardingStore((s) => s.replaying)

  const ref = useRef<HTMLDivElement>(null)
  /** 小三角的横向位置（相对横幅左边，像素）。null = 这一刻没有要指的按钮 */
  const [arrowX, setArrowX] = useState<number | null>(null)

  /*
    小三角对准亮着的那个按钮的正中。设计稿里是写死的百分比（58% / 34% / 30%），
    那只在 1440 宽、按钮不折行时成立——这里量真实位置，窗口变窄、按钮折行也指得准。
    每次渲染后都量一次：按钮的字会变（开始录音 → 结束录音），位置跟着变。
  */
  useLayoutEffect(() => {
    const measure = () => {
      const banner = ref.current
      const target = banner?.parentElement?.querySelector<HTMLElement>('.ob-target')
      if (!banner || !target) {
        setArrowX(null)
        return
      }
      const b = banner.getBoundingClientRect()
      const t = target.getBoundingClientRect()
      const x = Math.round(t.left + t.width / 2 - b.left)
      setArrowX((prev) => (prev === x ? prev : x))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  })

  if (guide.step === 'finish') {
    return (
      <div className="ob-banner ob-banner-done" role="status" data-testid="guide-banner" data-step="finish">
        <span className="ob-banner-label">{guide.copy.label}</span>
        <strong className="ob-banner-done-title">{guide.copy.title}</strong>
        <span className="ob-banner-body">{guide.copy.body}</span>
        <div className="ob-banner-actions">
          {replaying ? (
            // 从菜单重看的：人是从别处过来的，只有一条路，回到刚才在练的地方
            <button type="button" className="ob-banner-btn solid" data-testid="guide-finish-back" onClick={finishStay}>
              回到刚才的地方
            </button>
          ) : (
            <>
              <button type="button" className="ob-banner-btn solid" data-testid="guide-finish-home" onClick={finishToHome}>
                换成我自己的视频
              </button>
              <button type="button" className="ob-banner-btn" data-testid="guide-finish-stay" onClick={finishStay}>
                接着练这个
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={ref}
      className="ob-banner"
      role="status"
      data-testid="guide-banner"
      // 给测试的客观出口：引导认为自己在哪一步、走的是哪条路
      data-step={guide.step === 'reviewing' ? 'review' : guide.step}
      data-mic={guide.mic}
    >
      {arrowX !== null && <span className="ob-banner-arrow" aria-hidden="true" style={{ left: `${arrowX}px` }} />}
      <span className="ob-banner-label" data-testid="guide-label">
        {guide.copy.label}
      </span>
      <span className="ob-banner-text">
        <strong data-testid="guide-title">{guide.copy.title}</strong>
        <span className="ob-banner-body">{guide.copy.body}</span>
      </span>
      <button type="button" className="ob-banner-link" data-testid="guide-skip" onClick={skip}>
        跳过引导
      </button>
    </div>
  )
}

/**
 * 进了上手那一步、示例视频的字幕却还没好：先占住横幅的位置，告诉用户在等什么。
 * 字幕一到，跟读控制出现，这一条就换成真正的第一步。
 */
export function GuideLoading() {
  const active = useOnboardingStore((s) => s.stage === 'guide')
  const skip = useOnboardingStore((s) => s.skip)
  if (!active) return null

  return (
    <div className="ob-banner ob-banner-loading" role="status" data-testid="guide-banner" data-step="loading">
      <span className="ob-banner-label">上手试一次</span>
      <span className="ob-banner-text">
        <strong>正在准备示例视频的字幕，马上就好。</strong>
        <span className="ob-banner-body">准备好之后，从听第一句开始。</span>
      </span>
      <button type="button" className="ob-banner-link" data-testid="guide-skip" onClick={skip}>
        跳过引导
      </button>
    </div>
  )
}
