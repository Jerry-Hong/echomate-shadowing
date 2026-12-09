import { create } from 'zustand'
import type { MicFailureKind } from '@shared/mic'
import { starterUrl } from '@shared/starter-videos'
import { MicUnavailable } from '../recorder/mic'
import { useCaptionsStore } from '../store/captions'
import { usePlayerStore } from '../store/player'
import { useTipsStore } from '../store/tips'
import { useVideosStore } from '../store/videos'
import type { GuideStep } from './guide'
import { openMicTest, type MicTest } from './micTest'

/**
 * 引导用来上手的那个视频：Grit（shared/starter-videos.ts「入门」组的第一个）。
 * 6 分钟、语速慢、有人工字幕——第一句就短，适合"听一句、说一句"。
 */
export const GUIDE_VIDEO_ID = 'H14bBuluwB8'
export const GUIDE_VIDEO_URL = starterUrl(GUIDE_VIDEO_ID)

/**
 * 首次启动引导走到哪儿了（设计稿 Onb1 / Onb2 / Onb2ok / Onb2no / Guide1～5）。
 *
 *   off     不在引导里（走完了、跳过了，或者这根本不是第一次启动）
 *   intro   第 1 屏：怎么用
 *   mic     第 2 屏：麦克风，还没请求
 *   mic-ok  第 2 屏：允许之后（试音）
 *   mic-no  第 2 屏：被拒绝、或者没有设备
 *   guide   上手引导：在真实的跟读界面上走（第几步见 `step`）
 */
export type OnboardingStage = 'off' | 'intro' | 'mic' | 'mic-ok' | 'mic-no' | 'guide'

/**
 * 示例视频准备得怎么样了。第 1 屏一出现就开始在后台加载，到上手那一步通常已经好了。
 * 屏幕底部那行「正在准备字幕工具 / 字幕工具已就绪」读的就是它。
 */
export type SampleStatus = 'pending' | 'ready' | 'failed'

/**
 * 交给播放页去做的事。加载视频只有 PlayPage 的 `openVideo` 一个入口（播放器的挂载点在它手里），
 * 所以引导不自己碰播放器，而是留一张便条——和生词本「回到原句」是同一个做法。
 * `id` 每次都不一样：连着两张内容相同的便条也要各执行一次。
 */
export type OnboardingCommand = { kind: 'open'; url: string; id: number } | { kind: 'home'; id: number }

interface OnboardingState {
  stage: OnboardingStage
  step: GuideStep
  sample: SampleStatus
  /**
   * 麦克风：还没问 / 允许了 / 拿不到（原因见 micFailure）/ 用户说以后再说。
   * 只有 granted 才走录音和回听那几步，其余都走 GuideNoMic 的两步。
   */
  mic: 'unknown' | 'granted' | 'unavailable' | 'later'
  micFailure: MicFailureKind | null
  /** 系统的授权框正开着，等用户点 */
  asking: boolean
  /** 「要跳过吗」确认框开着（Esc 触发） */
  confirming: boolean
  command: OnboardingCommand | null

  /** 第 1 屏出现时调一次：开始在后台准备示例视频 */
  begin(): void
  next(): void
  askMic(): Promise<void>
  micLater(): void
  /** 进入上手引导。示例视频没准备好（没网、字幕抓不到）就直接结束，进首屏 */
  enterGuide(): void
  setStep(step: GuideStep): void
  /** 示例视频的字幕就绪 / 失败（由 Onboarding 组件盯着 store 报上来） */
  sampleReady(): void
  sampleFailed(): void
  /** 把麦克风标成拿不到（上手时按回车才发现系统那一侧拒了） */
  micLost(kind: MicFailureKind | null): void

  askSkip(): void
  cancelSkip(): void
  /** 跳过：介绍阶段回首屏，上手阶段留在当前视频 */
  skip(): void
  /** 完成页的两个按钮 */
  finishToHome(): void
  finishStay(): void
}

let commandId = 0
/** 试音开着的那支麦克风。离开「允许之后」那一屏就关掉 */
let micTest: MicTest | null = null
/** 示例视频是不是引导自己加进视频库的（引导开始前库里没有它） */
let sampleAddedByGuide = false

/** 试音此刻的音量（0～1）。没在试音时是 0 */
export function micTestLevel(): number {
  return micTest?.level() ?? 0
}

function closeMicTest(): void {
  micTest?.stop()
  micTest = null
}

function markDone(): void {
  void window.api.completeOnboarding().catch((e) => {
    console.warn('[onboarding] 没能记下"引导已完成"，下次启动还会出现：', e)
  })
}

/**
 * 回首屏时把示例视频从「最近练过」里拿掉——**只在它是引导自己加进去的、而且用户没练过它时**。
 * 否则用户跳过介绍之后，首屏会列着一个他从没打开过的视频。
 * 字幕还在路上时不删：主进程抓完还会把它写回库里，删了也白删。
 */
async function forgetUnusedSample(): Promise<void> {
  if (!sampleAddedByGuide) return
  sampleAddedByGuide = false
  if (useCaptionsStore.getState().status === 'loading') return
  try {
    await window.api.removeVideos([GUIDE_VIDEO_ID])
    await useVideosStore.getState().load()
  } catch (e) {
    console.warn('[onboarding] 没能把示例视频从视频库里拿掉：', e)
  }
}

export const useOnboardingStore = create<OnboardingState>((set, get) => {
  const send = (cmd: { kind: 'open'; url: string } | { kind: 'home' }) =>
    set({ command: { ...cmd, id: ++commandId } as OnboardingCommand })

  /** 结束引导、回首屏（跳过介绍、示例视频准备不了） */
  const endToHome = () => {
    closeMicTest()
    markDone()
    const forget = forgetUnusedSample()
    set({ stage: 'off', confirming: false, asking: false })
    send({ kind: 'home' })
    void forget
  }

  return {
    // 旗标来自主进程读的库，第一帧就准（见 preload 的 firstRun）
    stage: window.api.firstRun ? 'intro' : 'off',
    step: 'listen',
    sample: 'pending',
    mic: 'unknown',
    micFailure: null,
    asking: false,
    confirming: false,
    command: null,

    begin() {
      if (get().stage !== 'intro' || get().command) return
      // 没有网：视频和字幕都拿不到，不白等
      if (!navigator.onLine) {
        set({ sample: 'failed' })
        return
      }
      void window.api
        .listVideos()
        .then((list) => {
          sampleAddedByGuide = !list.some((v) => v.videoId === GUIDE_VIDEO_ID)
        })
        .catch(() => {})
      send({ kind: 'open', url: GUIDE_VIDEO_URL })
    },

    next() {
      if (get().stage === 'intro') set({ stage: 'mic' })
    },

    async askMic() {
      if (get().stage !== 'mic' || get().asking) return
      set({ asking: true })
      try {
        const handle = await openMicTest()
        // 等授权框的这段时间里用户可能已经跳过了
        if (get().stage !== 'mic') {
          handle.stop()
          return
        }
        micTest = handle
        set({ stage: 'mic-ok', mic: 'granted', micFailure: null, asking: false })
      } catch (e) {
        if (get().stage !== 'mic') return
        const kind = e instanceof MicUnavailable ? e.kind : 'init'
        set({ stage: 'mic-no', mic: 'unavailable', micFailure: kind, asking: false })
      }
    },

    micLater() {
      if (get().stage !== 'mic') return
      set({ mic: 'later' })
      get().enterGuide()
    },

    enterGuide() {
      const s = get()
      if (s.stage === 'off' || s.stage === 'guide') return
      closeMicTest()
      if (s.sample === 'failed') {
        endToHome()
        return
      }
      // 上手从"第 1 句、还没开始播"起步。介绍期间视频一直压在下面没动过，这里只把步骤归位
      set({ stage: 'guide', step: 'listen', asking: false, confirming: false })
    },

    setStep(step) {
      if (get().stage !== 'guide' || get().step === step) return
      // 走到完成页就算走完了：这时候退出应用，下次也不该再出引导
      if (step === 'finish') markDone()
      set({ step })
    },

    sampleReady() {
      if (get().sample === 'pending') set({ sample: 'ready' })
    },

    sampleFailed() {
      const s = get()
      if (s.stage === 'off' || s.sample === 'failed') return
      set({ sample: 'failed' })
      if (s.stage === 'guide') {
        // 已经在上手那一步了：不卡住用户，直接进首屏（用到时的提示会接着教）
        if (s.step !== 'finish') endToHome()
        return
      }
      // 还在介绍：把压在下面的播放视图收掉，介绍照常看完
      void forgetUnusedSample()
      send({ kind: 'home' })
    },

    micLost(kind) {
      set({ mic: 'unavailable', micFailure: kind })
    },

    askSkip() {
      const s = get()
      if (s.stage === 'off' || (s.stage === 'guide' && s.step === 'finish')) return
      set({ confirming: true })
    },

    cancelSkip() {
      set({ confirming: false })
    },

    skip() {
      const s = get()
      if (s.stage === 'off') return
      if (s.stage === 'guide') {
        // 人已经在真实的跟读界面上了：留在这儿，想换视频有「换一个视频」
        markDone()
        sampleAddedByGuide = false
        set({ stage: 'off', confirming: false })
        return
      }
      endToHome()
    },

    finishToHome() {
      if (get().stage !== 'guide') return
      sampleAddedByGuide = false
      set({ stage: 'off' })
      send({ kind: 'home' })
    },

    finishStay() {
      if (get().stage !== 'guide') return
      sampleAddedByGuide = false
      set({ stage: 'off' })
    },
  }
})

/*
  引导还在的时候，「用到时才出现的提示」先压住（不记成看过）：引导正带着用户一步步做，
  旁边再冒出一条别的提示只会抢注意力。引导一结束就放开，那两条提示照常等自己的时机。
*/
useTipsStore.getState().setHold(useOnboardingStore.getState().stage !== 'off')
useOnboardingStore.subscribe((s, prev) => {
  if ((s.stage === 'off') !== (prev.stage === 'off')) useTipsStore.getState().setHold(s.stage !== 'off')
})

/** 引导是不是正压在界面上面（介绍那几屏）。播放页的快捷键据此让路 */
export function introShowing(): boolean {
  const { stage } = useOnboardingStore.getState()
  return stage !== 'off' && stage !== 'guide'
}

/** 播放器现在放的是不是示例视频 */
export function onSampleVideo(): boolean {
  return usePlayerStore.getState().videoId === GUIDE_VIDEO_ID
}
