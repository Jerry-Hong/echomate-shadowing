import { GUIDE_VIDEO_ID } from '@shared/starter-videos'
import { Icon } from '../components/Icon'
import { usePlayerStore } from '../store/player'
import { useOnboardingStore } from './store'

/**
 * 上手引导第一步盖在视频上的封面。
 *
 * 视频还没开始播的时候，画面正中是 YouTube 自己的红色播放键——新用户的眼睛先落在那儿，
 * 而引导说的是下面的「播放这一句」和 Space。两处各说各的。
 * 所以这一步把视频中间接过来：缩略图压暗，中间写「按 Space 播放第一句」，点它和按 Space 是同一件事。
 * 一开始播（或已经听完停在句末）它就不在了，露出真正的播放器。
 *
 * **只在引导里有**（Jerry 2026-12-10 定）：平时打开视频不盖。
 * 没有进场和退场的动效：视频这一列不参与任何动效。
 */
export function GuideCover() {
  const guiding = useOnboardingStore((s) => s.stage === 'guide' && s.step === 'listen')
  const mine = usePlayerStore((s) => s.videoId === GUIDE_VIDEO_ID)
  // 字幕就绪之后才有"这一句"可播；在那之前引导还没开始走
  const ready = usePlayerStore((s) => s.shadowIndex >= 0)
  const idle = usePlayerStore((s) => !s.pausedForShadow && s.status !== 'playing' && s.status !== 'loading')
  const shadowContinue = usePlayerStore((s) => s.shadowContinue)

  if (!guiding || !mine || !ready || !idle) return null

  return (
    <button
      type="button"
      className="guide-cover"
      data-testid="guide-cover"
      // 键盘用户按 Space 就行（全局快捷键），不用再多一个 Tab 停靠点
      tabIndex={-1}
      onClick={shadowContinue}
    >
      {/* 没网、缩略图取不到时只剩深色底，字照样看得清 */}
      <img className="guide-cover-img" src={`https://i.ytimg.com/vi/${GUIDE_VIDEO_ID}/maxresdefault.jpg`} alt="" />
      <span className="guide-cover-body">
        <span className="guide-cover-play" aria-hidden="true">
          <Icon name="play-solid" size={28} />
        </span>
        <span className="guide-cover-text">
          按 <span className="ep-kbd">Space</span> 播放第一句
        </span>
      </span>
    </button>
  )
}
