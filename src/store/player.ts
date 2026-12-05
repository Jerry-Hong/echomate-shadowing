import { create } from 'zustand'
import {
  initialShadowIndex,
  nextUnitIndex,
  reachedUnitEnd,
  shouldPauseForUnit,
  unitsEndedBetween,
} from '@shared/shadow'
import {
  IDLE_AUTO_SHADOW,
  isListening,
  stepAutoShadow,
  type AutoShadowEvent,
  type AutoShadowState,
} from '@shared/shadow-vad'
import { DEFAULT_VAD_CONFIG, sanitizeVadConfig } from '@shared/vad-config'
import { DEFAULT_RECORD_CONFIG, isRecordFull, sanitizeRecordConfig } from '@shared/record-config'
import { DEFAULT_SHADOW_CONFIG, shadowSignature } from '@shared/shadow-config'
import type { RecordConfig, ShadowUnit, ShadowVadConfig } from '@shared/types'
import { parseStartMs, parseVideoId } from '@shared/youtube'
import { useMaskStore } from './mask'
import { useRecordingStore } from './recording'
import { createAdapter } from '../player/createAdapter'
import type { PlayerAdapter, PlayerStatus } from '../player/types'
import { micFailureMessage, type MicNeed } from '@shared/mic'
import {
  createVadEngine,
  VadUnavailable,
  type VadEngine,
  type VadFailureKind,
} from '../vad/engine'

/** 轮询播放位置的间隔。TDD §7.3 的跟读状态机也按这个节奏判断单元边界。 */
export const TICK_MS = 200

/**
 * 两跳之间最多差这么久，还算"连续播过去的"（v2-M2 §4B.3）。
 *
 * 「边听边揭」在普通播放下靠"播放头越过句末"揭开句子，而**拖进度条跳过的区间
 * 同样会越过一堆句末**——那些句子用户根本没听过，§4B.3 要求它们仍然遮着。
 * 主闸是 `lastTickMs = -1`（每个会让播放位置跳变的地方都重置），这里是副闸：
 * 哪天有人新增一条绕过 `seek()` 直接动 adapter 的路径，它还能兜住。
 *
 * ⚠️ 已知取舍：应用被切到后台时 ticker 会被节流，一跳可能超过这个值，
 * 那一句就**不会**被揭开。宁可漏揭也不误揭——漏揭用户再听一遍就有了，
 * 误揭是把没听过的答案直接送出去。
 */
const MAX_CONTINUOUS_GAP_MS = TICK_MS * 4

/** 自动跟读这一层现在处于什么状态。'off' 以外都意味着用户已经打开了它 */
export type VadStatus =
  /** 没开自动跟读 */
  | 'off'
  /** 正在要权限 / 加载模型 */
  | 'starting'
  /** 模型就绪，随时可以听 */
  | 'ready'
  /** 权限被拒 / 没麦克风 / 初始化失败 —— 已降级为手动 */
  | 'unavailable'

/**
 * ⚠️ 这里**曾经**有一个 `TIMEOUT_NOTICE`，由 `action === 'timeout'` 存进
 * `vadNotice`、在跟读栏上单独占一行（2026-10-16 真机发现，删掉了）。
 *
 * 它是**同一个事实的第二份拷贝**：超时这件事已经在 `auto.phase`（`timed_out`）里了。
 * 两份拷贝各渲染一行的后果是两行**互相打架**——跟读栏同时挂着
 * "第 5 句读完了 — 跟读后按空格继续" 和 "等了一会儿没听到你开口，先退回手动"，
 * 而用户压根没开口。现在那句话由 phase 推出来，只有一行（PlayerControls 的
 * `pausedLabel`），不可能再对不上。
 *
 * `vadNotice` 保留给**真的推不出来**的那种提示（"这条录音播不了"——
 * 它来自一次失败的播放调用，状态里没有任何东西记着它）。
 */

interface PlayerState {
  videoId: string | null
  status: PlayerStatus
  currentMs: number
  durationMs: number
  error: string | null
  /** 用户正在拖进度条时暂停轮询回写，否则滑块会被轮询拽回去 */
  scrubbing: boolean

  /**
   * 跟读单元的边界。由字幕 store 抓到字幕后推进来——
   * 边界暂停要在 200ms 轮询里判断，播放器必须自己拿得到，
   * 不能每次 tick 去问另一个 store。
   */
  units: ShadowUnit[]
  /** 跟读模式开关 */
  shadowMode: boolean
  /** 当前正在跟读哪一句；-1 表示没有（没开、没字幕、或已读到末尾） */
  shadowIndex: number
  /** 是否停在单元边界上等用户跟读（区别于用户自己按的暂停） */
  pausedForShadow: boolean
  /**
   * 用户**主动选中**的那一句（点全文里的句子、「重复本句」、生词本「回到原句」）。
   *
   * 它只做一件事：让那一句**照常停**，哪怕按规则本该跳过
   * （换人开头的两字附和、非语音）。用户点了它就是想练它——
   * 自动推进和主动选择是两回事。自动推进到下一句时清掉。
   */
  stickyUnit: number | null

  // ── v1-M5 自动跟读（VAD）。**全部叠加在上面那套手动通道之上，不替换它** ──
  /** VAD 参数（含总开关）。来自 settings，和设置页共用一份 */
  vad: ShadowVadConfig
  vadStatus: VadStatus
  /** 降级提示：为什么自动跟读用不了。null = 没出过事 */
  vadError: string | null
  /** 轻提示：等超时了。换句时清掉 */
  vadNotice: string | null
  /** PAUSED_FOR_SHADOW 里那层子状态（shared/shadow-vad.ts） */
  auto: AutoShadowState
  /**
   * 麦克风现在是不是真的开着。
   *
   * 它跟着 `reconcileEngine` 走（引擎在 + 状态机说该听），所以它说的是
   * **引擎的实际状态**，不是"我们希望它开着"。挂出来有两个用处：
   *   · 界面可以如实显示"正在录"（§6.1 手动跟读也录时，这是唯一的反馈）；
   *   · 测试能直接断言"该开的时候开、该关的时候关"——在这之前只能从
   *     phase 名字去猜，而 phase 和麦克风并不是一回事（timed_out / standby
   *     都是"停在那儿但麦是关的"）。
   */
  micOpen: boolean

  // ── v2-M4 跟读录音（§6）。**配置住在这里、数据住在 store/recording.ts** ──
  /**
   * 录音的开关与空间上限。
   *
   * 为什么和 `vad` 并排放在**这个** store 里，而不是放在 store/recording.ts：
   * 开关决定"要不要开麦"，而麦克风（引擎）挂在这里。配置和引擎不同住的话，
   * "开了录音但麦没开"这种事迟早发生，而且界面上看不出原因。
   * 录音的**数据**（哪几句有录音、占用多少、片段）在 store/recording.ts。
   */
  record: RecordConfig
  /**
   * 正在回听什么（§6.3）。null = 没在回听。
   *
   * `stage` 只对「原声→我的」有意义：先播视频里的原声，到句末再接上录音。
   * 把它放进 state 而不是藏在闭包里，是因为 200ms 轮询那边要看它
   * （"原声播到句末了吗"只有 ticker 知道）。
   */
  review: {
    kind: 'mine' | 'compare'
    unit: number
    stage: 'original' | 'mine'
    /**
     * 这次回听是**从全文里点麦克风图标**开始的（§6.1），不是跟读栏那三个按钮。
     *
     * 两者的存亡规则不一样：跟读栏那几个绑在"还停在这一句上"，
     * 而全文里那个图标**点的可能是别的句子**，而且按 §6.1 它不改变跟读状态、
     * 不跳转视频——所以不能拿"当前跟读句"去判它该不该活着。
     */
    fromTranscript: boolean
  } | null
  /**
   * 当前这份断句参数的指纹（`shadowSignature`）。
   *
   * 落录音时一起记下来（§6.4）：断句规则一变，句子编号就会错位，
   * 旧录音会对不上。它是"这条录音还算不算数"的快路判据。
   */
  segSig: string

  /** 启动时把存好的跟读配置读回来（VAD + 录音 + 断句指纹）。**不碰麦克风** */
  loadShadowConfig(): Promise<void>
  /** 「自动跟读」开关。开的那一刻才去要权限、加载模型 */
  setAutoShadow(on: boolean): Promise<void>
  /** 设置页改了 VAD 参数：落库 + 让正在跑的引擎当场生效 */
  setVadConfig(patch: Partial<ShadowVadConfig>): Promise<void>
  /** 「跟读录音」开关（设置页）。先落库再改 state，和 setAutoShadow 一致 */
  setRecordEnabled(on: boolean): Promise<void>
  /** 录音空间上限（设置页的四个档位，§6.7）。0 = 不限 */
  setRecordMaxBytes(maxBytes: number): Promise<void>
  /** VAD 引擎报上来的事件。测试也走这个口子（不需要麦克风） */
  vadEvent(event: AutoShadowEvent): void

  // ── v2-M4 回听 / 重录（§6.1 / §6.3）──
  /**
   * 把那个 `<audio>` 元素交给 store 管（组件挂载时调一次）。
   *
   * 和 `adapter` 一样是**命令式媒体句柄**，所以和它一样放在模块级变量里、
   * 不进 state：它不参与渲染，放进 state 只会让每次播放都触发重渲染。
   */
  attachReviewAudio(el: HTMLAudioElement | null): void
  /**
   * 「听我的」：播这一句的录音。
   *
   * @param unitIndex 省略 = 当前跟读句（跟读栏那个按钮）；
   *   显式给 = 全文里点了某一句的麦克风图标。
   * @param fromTranscript 来自全文图标。它**不改变跟读状态、不跳转视频**（§6.1）。
   */
  recordListen(unitIndex?: number, fromTranscript?: boolean): Promise<void>
  /** 「原声→我的」：先播这句原声，紧接着播录音（§6.1 定的顺序） */
  recordCompare(): Promise<void>
  /** 「重录」：删掉这一句已有的录音，重新开始收集；这一遍录完不自动续播 */
  recordRerecord(): Promise<void>
  /** 「停」/ 播完了：退出回听，停在当前句 */
  recordStopReview(): void

  load(url: string, container: HTMLElement): Promise<void>
  play(): void
  pause(): void
  toggle(): void
  seek(ms: number): void
  beginScrub(): void
  endScrub(ms: number): void

  setUnits(units: ShadowUnit[]): void
  setShadowMode(on: boolean): void
  /** 从第 index 句开头播放（文本里点句回切、跟读推进都走它） */
  playUnit(index: number): void
  /** 「继续」：播下一个单元 */
  shadowContinue(): void
  /** 「重复本句」：回到当前单元起点重播 */
  shadowRepeat(): void

  /**
   * 「外放要出声了，先把麦关掉」（v2.1-M2-5）。
   *
   * ⚠️⚠️ **这不是省电，是掐死一条回路。**
   * 跟读模式停在某一句时 VAD 正开着麦等你开口。这时候点词典的朗读，
   * 外放的声音会被麦收回去，于是：
   *   ① 被判成"你开口了" → 读完静音 → 倒计时到 → **视频自己翻页**；
   *   ② 同一段声音被写进这一句的录音（录音的音频就来自 VAD 引擎回调）；
   *   ③ 状态机判成"开始了新的一次跟读"，**把已经攒下的录音片段扔掉**。
   *
   * v2-M4 的「回听」是同一个问题，解法也在那儿：进 `reviewing`，麦关、
   * 不续播、不超时。所以这两个方法只是把那条现成的路开放给朗读用，
   * **状态机一行都不用改**（`speech-start` 第一句就是
   * `if (!isListening(state)) return NOTHING(state)`）。
   *
   * ⚠️ 必须成对调用，而且 `endExternalAudio` **一定要发得出去**：
   * 漏掉一次的表现是**麦再也不开了、自动跟读静默失效**，比原问题更糟。
   * 调用方要为"出声那一侧卡住"准备兜底（见 src/speech/speak.ts）。
   */
  beginExternalAudio(): void
  endExternalAudio(): void

  teardown(): void
}

let adapter: PlayerAdapter | null = null
let ticker: ReturnType<typeof setInterval> | null = null
/** VAD 引擎。只在「跟读模式 + 自动跟读」都开着时存在 */
let engine: VadEngine | null = null
/** 引擎当前是不是开着麦。和状态机的 isListening 对齐，避免重复 arm/disarm */
let micOpen = false
/** 认领哪一次 ensureEngine 的结果：中途关掉再打开时，旧的那次不许写回状态 */
let engineEpoch = 0
/**
 * 上一跳的播放位置，-1 = "这一跳不算连续"。
 *
 * 每个会让播放位置**跳变**的地方都要把它打回 -1（load / seek / goToUnit /
 * setUnits / teardown）。漏一处的后果是：往后拖进度条会把跳过的句子
 * 一次性全揭开，而界面上只表现为"怎么突然全开了"。
 */
let lastTickMs = -1
/**
 * 回听用的 `<audio>` 元素与它当前那个 `blob:` URL（v2-M4 §6.3）。
 *
 * 和 `adapter` 一样是命令式句柄，放模块级、不进 state。
 * `reviewUrl` 必须记着：blob URL 不撤销就会一直占着那份音频内存
 * （一条五秒的 WAV 160KB，练一小时几百条）。
 */
let reviewAudio: HTMLAudioElement | null = null
let reviewUrl: string | null = null

export const usePlayerStore = create<PlayerState>((set, get) => {
  const stopTicker = () => {
    if (ticker) {
      clearInterval(ticker)
      ticker = null
    }
  }

  const startTicker = () => {
    stopTicker()
    ticker = setInterval(() => {
      if (!adapter || get().scrubbing) return

      const currentMs = adapter.currentMs()
      const durationMs = adapter.durationMs()
      set({ currentMs, durationMs })

      const prevTickMs = lastTickMs
      lastTickMs = currentMs
      /**
       * 这一跳是不是"连续播过去的"。暂停期间位置不动（`currentMs > prevTickMs`
       * 为假），所以暂停不会被当成跳转——再按播放接着数，这一句照常揭开。
       */
      const continuous =
        prevTickMs >= 0 &&
        currentMs > prevTickMs &&
        currentMs - prevTickMs <= MAX_CONTINUOUS_GAP_MS

      // 跟读模式：到了当前单元末尾就停下等用户跟读。
      // 轮询有最多一个 TICK_MS 的滞后，所以实际会略微越过 endMs——
      // 这没关系，「继续」是跳到下一句开头，不依赖停在哪个精确位置。
      const s = get()

      /**
       * **视频播完了，而这一句的句末永远等不到。**（v2-M2，2026-10-11）
       *
       * 正常那支要求 `currentMs >= endMs` **且** `status === 'playing'`，
       * 末句上这两条会一起落空：
       *   · `endMs` 不小于视频总长时 `currentMs` 根本够不着（真实字幕里很常见）；
       *   · 就算只早几毫秒，那一跳往往已经变成 `'ended'` 了（轮询 200ms 一次）。
       * 于是跟读在最后一句上**一声不响地不停**，用户只会觉得"读到最后就不管我了"。
       *
       * 两个条件只开给"确实够不着"的单元，不碰别的句子：
       *   · `endMs >= durationMs` —— 句末在总长之外；
       *   · 当前就是**最后一个单元** —— 兜住"早几毫秒、轮询没看见"那种。
       *
       * 连锁推进不可能发生：最后一个单元的 `nextUnitIndex` 返回 -1，
       * `shadowIndex` 变成 -1 之后下面那道 `>= 0` 的闸就把这支关死了。
       */
      const unit = s.units[s.shadowIndex]
      const endedBeyondReach =
        s.status === 'ended' &&
        ((durationMs > 0 && (unit?.endMs ?? 0) >= durationMs) ||
          s.shadowIndex === s.units.length - 1)

      if (
        s.shadowMode &&
        !s.pausedForShadow &&
        // 正常那支本来就靠 reachedUnitEnd 对无效下标返回 false 挡住，
        // 这里显式写出来是为了上面那支能安全取 units[shadowIndex]
        s.shadowIndex >= 0 &&
        ((s.status === 'playing' && reachedUnitEnd(s.units, s.shadowIndex, currentMs)) ||
          endedBeyondReach)
      ) {
        /**
         * 停不停由 `shouldPauseForUnit` 说了算——手动和自动**共用这一个判断**。
         * 不停的那几种（非语音、换人开头的两字附和）直接推进到下一句、继续播，
         * 不暂停也不要求用户按任何键。
         *
         * ⚠️ 不推进 `shadowIndex` 的话这个分支每 200ms 触发一次，播放器会卡在原地。
         */
        if (shouldPauseForUnit(s.units[s.shadowIndex], s.shadowIndex === s.stickyUnit)) {
          adapter.pause()
          set({ pausedForShadow: true })
        } else {
          // 不停的单元（换人附和、非语音）直接播过去了 = 这一句听完了，
          // 和普通播放一致地揭开（§4B.3 那张表的最后一行）
          useMaskStore.getState().revealUnit(s.shadowIndex)
          set({ shadowIndex: nextUnitIndex(s.units, s.shadowIndex), stickyUnit: null })
        }
      }

      /**
       * 普通播放（跟读模式关）：一句**播完**就揭开这一句（§4B.3）。
       *
       * 跟读模式开着时走不到这里——那时该不该揭由「继续」和"不停的单元"
       * 两条路决定，停在句末等跟读的那一句绝不能提前揭开。
       *
       * 右边界在视频播到底时放开到 +∞：最后一句的 `endMs` 可能**不小于**
       * 视频总长，永远等不到"播放位置超过它"的那一跳，不放开就永远揭不开它。
       * 拖到结尾那种情况不受影响——`seek()` 已经把 lastTickMs 打回 -1，
       * `continuous` 为假。
       */
      if (!s.shadowMode && continuous) {
        const atEnd = durationMs > 0 && currentMs >= durationMs
        const ended = unitsEndedBetween(
          s.units,
          prevTickMs,
          atEnd ? Number.POSITIVE_INFINITY : currentMs,
        )
        for (const i of ended) useMaskStore.getState().revealUnit(i)
      }

      /**
       * 「原声→我的」的接力点（§6.1）：原声播到这一句末尾 → 暂停视频 → 播录音。
       *
       * 放在轮询里而不是用 `timeupdate`：句末判断本来就是这个轮询的职责
       * （200ms 精度，和跟读停句同一个量级）。
       *
       * `status === 'ended'` 那一支是兜底：末句的 `endMs` 可能不小于视频总长，
       * `currentMs >= endMs` 永远等不到（§4B.3 同一个坑），不兜的话
       * 「原声→我的」在最后一句上会永远停在原声那一半。
       */
      const review = s.review
      if (review?.stage === 'original') {
        const unit = s.units[review.unit]
        if (!unit || currentMs >= unit.endMs || s.status === 'ended') {
          adapter.pause()
          set({ review: { ...review, stage: 'mine' } })
          playReviewAudio()
        }
      }

      // 先对齐"现在该为哪一句听"，再推进倒计时/超时——
      // 反过来的话，刚停下的这一帧会拿着上一句的 since 去判超时。
      syncVad()
      dispatch({ type: 'tick', at: Date.now() })
    }, TICK_MS)
  }

  // ───────────────────────── 自动跟读（VAD）────────────────────────────
  //
  // 三层各管一件事，别互相越界：
  //   · shared/shadow-vad.ts  纯状态机——什么时候该续播。不认识麦克风
  //   · src/vad/engine.ts     麦克风与模型——有没有人在说话。不认识跟读单元
  //   · 这里                  把两者接到播放器上，并保证**手动通道一直好使**

  /** 把回听彻底收掉：停播、撤销 blob URL、清掉 review。只由 reconcileReview 调 */
  const stopReview = () => {
    if (reviewAudio) {
      reviewAudio.pause()
      // 不清 src 的话 Chromium 会继续持有那份 blob，撤销了也不释放
      reviewAudio.removeAttribute('src')
      reviewAudio.load()
    }
    if (reviewUrl) {
      URL.revokeObjectURL(reviewUrl)
      reviewUrl = null
    }
    if (get().review) set({ review: null })
  }

  /** 取这一句的录音，包成一个 blob: URL 交给 `<audio>`。没有录音时返回 false */
  const loadReviewAudio = async (unitIndex: number): Promise<boolean> => {
    const videoId = get().videoId
    if (!videoId || !reviewAudio) return false

    const bytes = await useRecordingStore.getState().read(videoId, unitIndex)
    if (!bytes || bytes.length === 0) return false

    if (reviewUrl) URL.revokeObjectURL(reviewUrl)
    // CSP 只放行 `media-src 'self' blob:`，所以必须走 blob——
    // 这也是 IPC 那边给字节而不给文件路径的原因
    // ⚠️ 传 `bytes.buffer` 而不是 `bytes`：Uint8Array 的 buffer 在类型上
    // 可能是 SharedArrayBuffer，而 BlobPart 只接受 ArrayBuffer。
    // 这里的字节来自 IPC（结构化克隆的产物，一定是普通 ArrayBuffer），
    // 但得把这件事说给类型系统听，不然 tsc 不过。
    reviewUrl = URL.createObjectURL(
      new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/wav' }),
    )
    reviewAudio.src = reviewUrl
    return true
  }

  /** 真的播起来。自动播放被拦、解码失败都不该把跟读状态搞坏 */
  const playReviewAudio = () => {
    void reviewAudio?.play().catch((e) => {
      console.warn('[record] 回听播不了：', e)
      set({ vadNotice: '这条录音播不了，重录一次试试' })
      dispatch({ type: 'review-end', at: Date.now() })
    })
  }

  /**
   * 这一刻谁在要麦克风（§6.2 最后一条：**把"开麦"和"自动续播"分开**）。
   *
   * 两个用途可以单独开：
   *   · 自动跟读 —— 听你读完了没有，替你按「继续」；
   *   · 跟读录音 —— 把你读的存下来（手动跟读也录，§6.1）。
   * 都没开 → 压根不建引擎、不碰麦克风（和 v2-M4 之前的行为一个字不差）。
   *
   * ⚠️ **空间满了之后录音不再要麦**（§6.7，2026-10-16 Xixi 定）。
   * 这一条只管录音那一侧：
   *   · 只开录音 + 已满 → 开麦**什么都换不来**（不录，也不翻页），
   *     而界面上麦克风是开着的（`data-mic="open"`、徽标亮着）——
   *     用户只会以为还在录。一个既无用又误导的开麦，不如不开。
   *   · 自动跟读开着 + 已满 → **照常开麦**：它要麦是为了"听你读完了没有"，
   *     那件事和磁盘满不满毫无关系，停掉等于顺手废掉另一个功能。
   *
   * 判据从 recording store 现读（单向依赖，和别处一样）。满了那一刻不需要
   * 任何人来通知这里：ticker 每 200ms 一次的 `syncVad()` 会把
   * `listenUnit()` 算成 -1，引擎当场 `disarm()`（它的 pauseStream 停音轨，
   * 系统的麦克风指示灯也会跟着熄）。
   */
  const micNeed = (): MicNeed => {
    const s = get()
    const full = isRecordFull(useRecordingStore.getState().usage)
    return { auto: s.vad.enabled, record: s.record.enabled && !full }
  }

  /**
   * 用户**开着**哪几样。和 `micNeed()` 刻意分开：
   * 那个回答"这一刻该不该开麦"（会被"空间满了"减掉一项），
   * 这个回答"用户开了什么功能"——**降级文案按这个说**。
   *
   * 混用的话，只开录音的人在空间满之后遇到麦克风故障，会看到一句
   * "麦克风不可用"（两项都为 false 那条兜底），而他明明开着录音——
   * 那句话等于什么都没说。
   */
  const micIntent = (): MicNeed => {
    const s = get()
    return { auto: s.vad.enabled, record: s.record.enabled }
  }

  const needsMic = (): boolean => {
    const n = micNeed()
    return n.auto || n.record
  }

  /**
   * 这一刻该不该听、该为哪一句听。-1 = 不该听。
   *
   * ⚠️ 判据里**没有** `vad.enabled`，只有"有人要麦 + 引擎就绪"。
   * 录音自己就是开麦的理由（§6.1）；而"听完了要不要替你按继续"是**另一件事**，
   * 由状态机里那个 `autoContinue` 回答（它从 `config.enabled` 取）。
   * 两件事混在一个判据里的话，"只开录音"这个组合要么开不了麦、
   * 要么顺手把自动续播也带上。
   */
  const listenUnit = (): number => {
    const s = get()
    if (!s.shadowMode || !s.pausedForShadow) return -1
    if (!needsMic() || s.vadStatus !== 'ready') return -1
    return s.shadowIndex
  }

  /**
   * 引擎跟着状态机走。
   *
   * `arm/disarm` 是 async 的，但**判断是同步的**——`micOpen` 这个同步标志
   * 保证不会在一次切换里连发两个 start。真正的串行化在 engine 里（见那边的 queue）。
   */
  const reconcileEngine = (state: AutoShadowState) => {
    const want = engine !== null && isListening(state)
    if (want === micOpen) return
    micOpen = want
    // state 里那份是给界面和测试看的；模块级那个是防重复 arm/disarm 的同步闸
    set({ micOpen: want })
    void (want ? engine?.arm() : engine?.disarm())
  }

  /**
   * 把一个事件喂给状态机，并执行它要求的动作。
   *
   * 自动续播就是**调用手动的那个 `shadowContinue`**，不是另写一条路径。
   * 两条路径的话，"手动能用但自动跳错句"这种事迟早会发生，而且很难看出来。
   */
  const dispatch = (event: AutoShadowEvent) => {
    const s = get()
    const { state, action, newPass } = stepAutoShadow(s.auto, event, s.vad)

    /**
     * 这一句开始新的一次跟读 → 把上一次攒着的录音片段扔掉（§6.2）。
     *
     * 判断是状态机做的（见 shadow-vad.ts 的 newPass）：同一次跟读里的
     * 误触发不算重来。漏掉这一下的后果是同一句读两遍时 WAV 里那句话
     * 出现两遍，而"每句只保留最新一次"（§6.4）在用户眼里就是"重读就该覆盖"。
     */
    if (newPass && s.videoId) {
      useRecordingStore.getState().beginUnit(s.videoId, state.unit)
    }

    if (state !== s.auto) {
      // 重新开始等一句 → 把上一句留下的超时提示撕掉
      const clearNotice = state.phase === 'wait_speech' && s.auto.phase !== 'wait_speech'
      set({ auto: state, ...(clearNotice ? { vadNotice: null } : {}) })
    }
    reconcileEngine(state)


    /**
     * `action === 'timeout'` **这里什么都不做**，是有意的（2026-10-16 改）。
     *
     * 它说的是"这一次跟读我不等了"，而那件事已经完整地落在 `state.phase`
     * （`timed_out`）里了——界面从 phase 推出那一行字。原先在这儿顺手存一句
     * `vadNotice`，等于把同一个事实抄了第二份，然后两份各渲染一行、
     * 在真机上互相打架（见上面那段注释）。
     */
    if (action === 'continue') get().shadowContinue()
  }

  /**
   * 一段语音说完了：**先把音频记在哪一句名下，再喂给状态机**（§6.2）。
   *
   * ⚠️ 顺序不能反。`dispatch` 这一下可能当场要求「继续」
   * （`silenceMs` 钳到下限时倒计时是 0），于是 `auto.unit` 已经变成下一句了——
   * 反过来写的话录音会挂到下一句名下，表现成"回听听到的是隔壁那句"，
   * 而时长、字节、界面全都对得上，没有任何报错。
   */
  const collectThenDispatch = (audio?: Float32Array) => {
    const s = get()
    const unit = s.auto.unit
    const videoId = s.videoId
    const canRecord = s.record.enabled && audio && audio.length > 0 && unit >= 0 && videoId

    if (canRecord) useRecordingStore.getState().collect(videoId, unit, audio)

    dispatch({ type: 'speech-end', at: Date.now() })

    /**
     * 落盘。**每段都存一次**，不等这一句结束：
     * 用户可能直接退出应用，已经读出来的东西必须已经在盘上（§6.4）。
     * 不 await——存盘慢不该让状态机等着，失败由 recording store 自己说。
     */
    if (canRecord) {
      const unitInfo = s.units[unit]
      void useRecordingStore.getState().commit(videoId, unit, {
        startMs: unitInfo?.startMs ?? 0,
        endMs: unitInfo?.endMs ?? 0,
        text: unitInfo?.text ?? '',
        segSig: s.segSig,
      })
    }
  }

  /**
   * 回听该不该继续。**和 `syncVad` 同一条路子：从播放器状态推出来，不靠开关事件。**
   *
   * 条件只有一句话：**还停在当初开始回听的那一句上**。于是 §6.3 要求的四条
   * 退出路径全都自动成立，一条都不用单独记：
   *   · 按「继续」/ 空格  → shadowIndex 变了（或 pausedForShadow 变 false）
   *   · 拖进度条         → pausedForShadow 变 false
   *   · 关掉跟读模式     → shadowMode 变 false
   *   · 换视频 / 删视频  → videoId 变了、units 换了
   *
   * ⚠️ **不能拿状态机的 phase 当判据**（第一版就是这么写的，错了）：
   * 自动跟读关着时 `desiredUnit()` 恒为 -1、状态机一直是 idle，
   * 于是每 200ms 的那次 sync 都会被当成"离开了 reviewing"，
   * 刚开始播的录音在下一跳就被掐掉——而界面上只表现为"点了听我的没声音"。
   * 回听是**手动跟读也要能用**的功能（§6.1），判据里不能掺进 VAD 的状态。
   */
  const reconcileReview = () => {
    const s = get()
    const r = s.review
    if (!r) return

    // 换视频 / 回到"等待链接"：两种来源都该停
    if (s.videoId === null) {
      stopReview()
      return
    }

    /**
     * 全文图标点出来的那种**不绑在跟读状态上**（§6.1：不改变跟读状态、
     * 不跳转视频）。它由自己结束：播完（ended）、点「停」、点另一句的图标，
     * 或者换视频。拿"当前跟读句"去判它的话，点第 12 句的图标会在下一个
     * 200ms 轮询里被当成"离开了第 5 句"而掐掉。
     */
    if (r.fromTranscript) return

    if (s.shadowMode && s.pausedForShadow && s.shadowIndex === r.unit) return
    stopReview()
  }

  /**
   * 每次播放器状态可能变化之后都调它。**漏调的代价是残留上一句的判定**——
   * 上一句的"说话结束"会把下一句直接跳过去，而界面上看不出任何原因。
   * 所以不用"进入/离开"那种成对的开关，改成每次都重算一遍该听哪一句。
   */
  const syncVad = () => {
    const s = get()

    // 回听和麦克风一样"每次都重算"，漏不掉（见 reconcileReview）
    reconcileReview()

    /**
     * **要麦的人回来了，但引擎还没建**（§6.7）。
     *
     * 只会在一种情况下成立：录音空间满过一次。满了的时候录音不要麦
     * （见 micNeed），于是 `ensureEngine` 当初直接返回了；清理之后
     * `micNeed().record` 又变成真，而这条路上**没有任何开关被动过**——
     * 没有这一下的话，用户清理完看着"⏺ 录音开着"，而麦永远不会再开。
     *
     * 刻意只在 `off` 这一态补建：`starting` 正在建、`ready` 已经有了，
     * 而 `unavailable` 是终态（重试没用，§3.6 的降级）——那三种都不该碰。
     * 和"从播放器状态推出来，不靠开关事件"（reconcileReview / syncVad 的立场）
     * 是同一条路子：它自愈，没有哪个调用点需要记得。
     */
    if (s.shadowMode && s.vadStatus === 'off' && needsMic()) void ensureEngine()

    /**
     * 不该停的单元一律不开麦、不等开口，直接播过去。
     * 判据和手动跟读**同一个** `shouldPauseForUnit`：
     * 非语音（BACKLOG 第 17 条）、换人开头的两字附和（R0，v2-M1）。
     * 否则自动跟读会停在那儿等一个永远不会来的跟读。
     *
     * 正常情况下走不到这里——ticker 里那一步已经不会把这类单元停下来了。
     * 留着是兜底：`pausedForShadow` 还可能从别的路径变成 true。
     */
    if (
      s.shadowMode &&
      s.pausedForShadow &&
      needsMic() &&
      s.vadStatus === 'ready' &&
      s.shadowIndex >= 0 &&
      !shouldPauseForUnit(s.units[s.shadowIndex], s.shadowIndex === s.stickyUnit)
    ) {
      get().shadowContinue()
      return
    }

    dispatch({ type: 'sync', unit: listenUnit(), at: Date.now() })
  }

  /**
   * 降级：退回 v0 手动，并把原因说出来。
   *
   * 三条路都归到这里——建引擎时就失败、跑着跑着权限被收回、设备被拔掉。
   * 共用一个出口，是为了"自动跟读不可用"这句话在哪种原因下都必然出现一次。
   */
  const degrade = (kind: VadFailureKind) => {
    engine = null
    micOpen = false
    set({
      vadStatus: 'unavailable',
      // 按**用户实际开着的那几样**说话（§6.2）：只开了录音的人
      // 不该看到"自动跟读不可用，已切换为手动"——他从没开过那个开关。
      // 用 micIntent 而不是 micNeed：空间满了的时候录音**不要麦**，
      // 但用户确实开着它，文案该照他开的说
      vadError: micFailureMessage(kind, micIntent()),
      auto: IDLE_AUTO_SHADOW,
      micOpen: false,
    })
  }

  /** 拆掉引擎并回到"没在听"。关自动跟读、关跟读模式、换视频都走它 */
  const dropEngine = () => {
    engineEpoch += 1
    const dying = engine
    engine = null
    micOpen = false
    void dying?.destroy()
    set({ auto: IDLE_AUTO_SHADOW, micOpen: false })
  }

  /**
   * 开关动过之后，把引擎调整到该有的状态。**两个开关共用这一段**。
   *
   * 为什么不能让它们各自 `dropEngine()`：麦克风是**共享**的。
   * 关掉自动跟读时如果无条件拆引擎，开着的录音会跟着静默失效——
   * 开关还亮着「录音 ✓」，而它什么都不录了，界面上没有任何迹象。
   *
   * `justEnabled` 为真时顺便把上一次的失败清掉：关掉再打开 = 重试一次
   * 授权 / 初始化，不必重开应用（v1 TDD §3.6）。
   */
  const reconcileMic = async (justEnabled: boolean) => {
    if (!needsMic()) {
      dropEngine()
      set({ vadStatus: 'off', vadError: null })
      return
    }

    if (justEnabled) set({ vadStatus: engine ? get().vadStatus : 'off', vadError: null })

    if (!engine) {
      await ensureEngine()
      return
    }

    /**
     * 引擎留着（另一个用途还要用它），但判定要**立刻**跟上。
     *
     * 这一下必须把当前这次跟读作废（先 sync 到 -1 再重算）：`autoContinue`
     * 是在一次跟读**开始那一刻**定下来的，不作废的话，"停在句末时关掉自动跟读"
     * 之后读完那一句**还会自动翻页一次**——用户刚刚才说了不要。
     */
    dispatch({ type: 'sync', unit: -1, at: Date.now() })
    syncVad()
  }

  /**
   * 需要的时候才建引擎：**「跟读模式」开着，而且自动跟读或录音至少开一个**。
   *
   * 不在应用启动时建：那会在用户还没表达任何跟读意图时就弹出麦克风授权，
   * 这种弹窗最容易被顺手点"拒绝"，之后再想开就得去系统设置里翻。
   * 也不拖到第一次停下来才建：模型加载要一两秒，第一句会明显干等。
   * 挂在"开跟读模式"上正好——那时视频正在播第一句，加载藏在里面。
   */
  const ensureEngine = async () => {
    const s = get()
    // 两个用途任一开着就建（§6.2）；都没开时一个字都不做——
    // 不建引擎、不要权限、不碰麦克风
    if (!s.shadowMode || !needsMic()) return
    if (engine || s.vadStatus === 'starting') return

    const epoch = ++engineEpoch
    set({ vadStatus: 'starting', vadError: null })

    try {
      const created = await createVadEngine(get().vad, {
        onSpeechStart: () => dispatch({ type: 'speech-start', at: Date.now() }),
        onSpeechEnd: (audio) => collectThenDispatch(audio),
        onMisfire: () => dispatch({ type: 'misfire', at: Date.now() }),
        // 开麦时才暴露出来的问题（权限被收回、麦克风被拔）。
        // vad-web 的 errored 是终态，重试没用，只能降级
        onFailure: (kind) => {
          if (epoch !== engineEpoch) return
          void created.destroy()
          degrade(kind)
        },
      })

      // 加载期间用户可能已经关掉了——那就地销毁，别留一个没人管的麦克风
      if (epoch !== engineEpoch) {
        void created.destroy()
        return
      }
      engine = created
      micOpen = false
      set({ vadStatus: 'ready' })
      syncVad()
    } catch (e) {
      if (epoch !== engineEpoch) return
      /**
       * TDD §3.6 降级：**运行期即时行为，不需要重开应用**。
       * `vad.enabled` 保持为 true（用户的意图没变），但 vadStatus 是 unavailable，
       * 于是 desiredUnit 恒为 -1 —— 跟读体验退回 v0 手动，一个字不差。
       */
      degrade(e instanceof VadUnavailable ? e.kind : 'init')
    }
  }

  /**
   * 跳到第 index 句并播放。
   *
   * @param sticky 用户**主动选中**的（点句子 / 重复本句 / 回到原句）→ 那一句照常停。
   *   自动推进（`shadowContinue`）传 false，否则每次续播都会变成"用户选的"，
   *   附和不停这条规则就永远不生效了。
   */
  const goToUnit = (index: number, sticky: boolean) => {
    const s = get()
    const unit = s.units[index]
    if (!adapter || !unit) return
    // 跳过去了，中间那段不算听过（§4B.3：往后跳过的仍然遮着）
    lastTickMs = -1
    adapter.seekTo(unit.startMs)
    adapter.play()
    set({
      currentMs: unit.startMs,
      shadowIndex: index,
      pausedForShadow: false,
      stickyUnit: sticky ? index : null,
    })
    syncVad()
  }

  return {
    videoId: null,
    status: 'idle',
    currentMs: 0,
    durationMs: 0,
    error: null,
    scrubbing: false,
    units: [],
    shadowMode: false,
    shadowIndex: -1,
    pausedForShadow: false,
    stickyUnit: null,

    vad: DEFAULT_VAD_CONFIG,
    vadStatus: 'off',
    vadError: null,
    vadNotice: null,
    auto: IDLE_AUTO_SHADOW,
    micOpen: false,
    record: DEFAULT_RECORD_CONFIG,
    segSig: shadowSignature(DEFAULT_SHADOW_CONFIG),
    review: null,

    async loadShadowConfig() {
      const saved = await window.api.getShadowConfig()
      set({
        vad: sanitizeVadConfig(saved.vad),
        record: sanitizeRecordConfig(saved.record),
        // 指纹按**主进程清洗后**的参数算，和它落库时用的是同一个函数
        segSig: shadowSignature(saved),
      })
      // 占用是全局的（不分视频），启动时读一次：§6.7 要求启动时也判一次
      // "是不是已经超出上限"，而那个判断只需要占用和上限两个数
      await useRecordingStore.getState().loadUsage()
    },

    async setAutoShadow(on) {
      // 先落库再动引擎：反过来的话，引擎起来了但开关没存上，
      // 下次启动又是关的，而用户明明看见它开过
      const saved = await window.api.setShadowConfig({ vad: { enabled: on } })
      set({ vad: sanitizeVadConfig(saved.vad), vadNotice: null })
      await reconcileMic(on)
    },

    /**
     * 「跟读录音」开关（设置页）。和 `setAutoShadow` **走同一条收尾路径**：
     * 两个开关共用一个引擎，谁都不能单独决定它的生死（§6.2）。
     */
    async setRecordEnabled(on) {
      const saved = await window.api.setShadowConfig({ record: { enabled: on } })
      set({ record: sanitizeRecordConfig(saved.record) })
      await reconcileMic(on)
      // 刚开录音时顺便把占用读回来（§6.7 的"启动时也判一次"同一个理由）
      if (on) await useRecordingStore.getState().loadUsage()
    },

    async setVadConfig(patch) {
      const saved = await window.api.setShadowConfig({ vad: patch })
      const vad = sanitizeVadConfig(saved.vad)
      set({ vad })
      // 正在跑的引擎当场跟上，不用关了再开——否则"调了灵敏度没反应"
      engine?.setConfig(vad)
    },

    async setRecordMaxBytes(maxBytes) {
      const saved = await window.api.setShadowConfig({ record: { maxBytes } })
      set({ record: sanitizeRecordConfig(saved.record) })
      // 上限变了，"是不是已经超出"跟着变（§6.7：改小上限要立刻生效）
      await useRecordingStore.getState().loadUsage()
    },

    vadEvent(event) {
      dispatch(event)
    },

    attachReviewAudio(el) {
      reviewAudio = el
    },

    /**
     * 外放出声前后关麦 / 开麦（v2.1-M2-5）。理由见接口那边的注释。
     *
     * 复用 `review-start` / `review-end` 而不是新增事件：对状态机来说
     * "外放正在出声"就是同一件事，多一个事件只会多一条要维护的分支。
     * 没停在任何句子上时 `review-start` 本来就是空操作——那正合适，
     * 播放中朗读不需要关麦（麦本来就没开）。
     */
    beginExternalAudio() {
      dispatch({ type: 'review-start', at: Date.now() })
    },

    endExternalAudio() {
      dispatch({ type: 'review-end', at: Date.now() })
    },

    /**
     * 「听我的」（§6.1）。
     *
     * `unitIndex` 省略时听**当前跟读句**（跟读栏上那个按钮）；
     * 显式给的时候是全文里点某一句的麦克风图标（第 5 步），
     * 那条路**不改变当前跟读句、不跳转视频**——`review-start` 只动 phase，
     * `auto.unit` 一个字不碰。
     */
    async recordListen(unitIndex, fromTranscript = false) {
      const index = unitIndex ?? get().shadowIndex
      if (index < 0) return

      /**
       * **先把上一条收掉**（§6.1：正在回听另一句时点图标，要先停再播）。
       *
       * 光设新 src 不够：如果上一次是「原声→我的」而且还在播原声那一半，
       * 视频正响着——不显式暂停的话，接下来会变成视频和录音一起响。
       * 这一下只在"确实正在播原声"时做，所以它不会去碰别的播放路径
       * （`stopReview` 本身绝不碰播放器，见那边的注释）。
       */
      const prev = get().review
      if (prev?.kind === 'compare' && prev.stage === 'original') adapter?.pause()
      stopReview()

      if (!(await loadReviewAudio(index))) return

      // 先进状态机：麦克风必须在出声之前就关掉，否则外放的声音会被收回去
      dispatch({ type: 'review-start', at: Date.now() })
      set({ review: { kind: 'mine', unit: index, stage: 'mine', fromTranscript } })
      playReviewAudio()
    },

    /**
     * 「原声→我的」（§6.1 / §6.3）。
     *
     * 原声用的就是现有的"重复本句"能力（`seekTo(startMs)` 播到 `endMs`），
     * 不另开一条播放路径。到句末由 200ms 轮询接手（见 ticker 里那一段）。
     *
     * **先把录音准备好再播原声**：反过来的话，原声播完才去发 IPC 取字节，
     * 中间会空一下——而这个按钮的全部意义就是"紧接着"听到自己的。
     */
    async recordCompare() {
      const s = get()
      const index = s.shadowIndex
      const unit = s.units[index]
      if (index < 0 || !unit || !adapter) return
      if (!(await loadReviewAudio(index))) return

      dispatch({ type: 'review-start', at: Date.now() })
      set({ review: { kind: 'compare', unit: index, stage: 'original', fromTranscript: false } })

      /**
       * ⚠️ **不动 `pausedForShadow`**。它仍然是 true（我们确实还停在这一句上），
       * 于是 ticker 里那个"到句末就暂停"的分支整段跳过，不会在原声播到句末时
       * 又把这一句重新"停"一遍、也不会推进 shadowIndex。
       */
      lastTickMs = -1
      adapter.seekTo(unit.startMs)
      adapter.play()
    },

    /**
     * 「重录」（§6.3）。
     *
     * 三件事：删掉已有的那条（连带内存里的片段）、回到等你开口、
     * **这一遍不自动续播**（`rerecord` 事件把 autoContinue 钉成 false，
     * 2026-10-15 定：录完让人先听效果，不管自动跟读开没开）。
     */
    async recordRerecord() {
      const s = get()
      const index = s.shadowIndex
      if (index < 0 || !s.videoId) return

      await useRecordingStore.getState().forget(s.videoId, index)
      // 删完再进状态机：顺序反了的话，刚 arm 的麦收到的第一段
      // 可能在 forget 清片段之前就到了，于是新录的头被扔掉
      dispatch({ type: 'rerecord', at: Date.now() })
    },

    /**
     * 「停」/ 录音播完了。
     *
     * 两件事都要做，缺一不可：
     *   · `review-end` 给状态机——自动跟读开着时它从 `reviewing` 走到 `standby`
     *     （停在当前句、麦仍然关着，§6.3）；
     *   · `stopReview()` 停播 + 撤 blob + 清掉 `review`。
     *
     * ⚠️ **不能只发事件**。这是一条"用户明确说停"的**显式**出路，而播放器状态
     * 一个字都没变（还停在同一句上）——所以 `reconcileReview` 那条推导判据
     * 照样成立、不会替我们收尾；而自动跟读关着时状态机本来就是 idle，
     * `review-end` 是个空操作。只发事件的话，录音会一直响到放完，
     * 而「停」按钮看起来点了没反应。
     *
     * 分工：**显式出路自己收尾，隐式出路（换句 / 拖进度条 / 关跟读 / 换视频）
     * 由 reconcileReview 推导**。
     */
    recordStopReview() {
      dispatch({ type: 'review-end', at: Date.now() })
      stopReview()
    },

    async load(url, container) {
      const videoId = parseVideoId(url)
      if (!videoId) {
        set({ error: '这不像一个 YouTube 视频链接，检查一下再试', status: 'error' })
        return
      }

      // 换视频前先拆掉旧的，避免两个播放器同时在跑
      adapter?.destroy()
      stopTicker()
      lastTickMs = -1
      // 重新加载同一个视频时 videoId 不变，reconcileReview 那条推导抓不到它，
      // 所以这里显式停一下：换的是哪个视频都一样，回听不该跨过"重新加载"
      stopReview()

      set({
        videoId,
        error: null,
        status: 'loading',
        currentMs: 0,
        durationMs: 0,
        scrubbing: false,
        // 换视频了，旧字幕的单元边界不能留着
        units: [],
        shadowIndex: -1,
        pausedForShadow: false,
        stickyUnit: null,
      })
      syncVad()

      adapter = createAdapter({
        container,
        onStatus: (status) => set({ status }),
        onError: (message) => set({ error: message, status: 'error' }),
      })

      try {
        await adapter.load(videoId, parseStartMs(url))
        set({ durationMs: adapter.durationMs() })
        startTicker()
      } catch (e: unknown) {
        set({
          status: 'error',
          error: e instanceof Error ? e.message : String(e),
        })
      }
    },

    /**
     * 每个"不再停在句末"的出口都要 syncVad()。
     * 它做的是**关麦克风 + 清空子状态**——漏一处，上一句的判定就会残留到下一句。
     */
    play() {
      set({ pausedForShadow: false })
      syncVad()
      adapter?.play()
    },

    pause() {
      adapter?.pause()
    },

    toggle() {
      if (get().status === 'playing') adapter?.pause()
      else get().play()
    },

    seek(ms) {
      const s = get()
      if (!adapter) return
      const clamped = Math.max(0, Math.min(ms, s.durationMs || ms))
      /**
       * 拖进度条 = 跳转，这一跳**不算听过**。
       * 往后拖跳过的句子因此仍然遮着；往回拖也不会把中间那段重新算一遍
       *（已经揭开的本来就留着，揭开记录只增不减）。
       */
      lastTickMs = -1
      adapter.seekTo(clamped)
      set({
        currentMs: clamped,
        // 拖到别处就该跟读别处那句，否则会立刻在旧句的边界上又停一次
        shadowIndex: s.shadowMode ? initialShadowIndex(s.units, clamped) : s.shadowIndex,
        pausedForShadow: false,
        stickyUnit: null,
      })
      syncVad()
    },

    setUnits(units) {
      const s = get()
      // 换了一份字幕，句末位置全变了，上一跳的位置没有参考价值
      lastTickMs = -1
      /**
       * 字幕就绪 = 可以问"这个视频哪几句有录音"了（§6.1 的全文麦克风图标、
       * §6.3 的三个按钮都要它）。放在这里而不是 PlayPage：URL 栏、视频库、
       * 生词本「回到原句」三条路最后都汇到这个函数，挂在这儿漏不掉。
       *
       * `units` 为空是"换视频了/清空了"：那时只清掉索引，不去问。
       */
      const recording = useRecordingStore.getState()
      if (units.length > 0 && s.videoId) void recording.loadForVideo(s.videoId)
      else recording.reset()
      set({
        units,
        // 跟读模式开着的时候换了字幕，重新定位到当前位置所在的句子
        shadowIndex: s.shadowMode ? initialShadowIndex(units, s.currentMs) : -1,
        pausedForShadow: false,
        stickyUnit: null,
      })
      syncVad()
    },

    setShadowMode(on) {
      const s = get()
      if (!on) {
        // 关掉跟读就恢复连续播放——但只在"是跟读停下的"时候才自动续播，
        // 用户自己按的暂停不该被这个开关弄成播放。
        /**
         * 正**停在某一句末尾等跟读**时关掉跟读模式：那一句已经整句播完了，
         * 接下来按普通播放的规则它本该是揭开的——但播放头已经越过它的句末，
         * 普通播放那条"越过句末才揭"的规则再也轮不到它，不补这一下
         * 它会永远遮着（§4B.3 的"一句播完就揭开"在这条路上失效）。
         */
        if (s.pausedForShadow) useMaskStore.getState().revealUnit(s.shadowIndex)
        set({ shadowMode: false, shadowIndex: -1, pausedForShadow: false, stickyUnit: null })
        // 不跟读了就没理由再占着麦克风
        dropEngine()
        // ⚠️ 视频已经播完时不要再 play()：真实的 YouTube 播放器会从头重播
        //（和 shadowContinue 那处同一条，见那边的注释）
        if (s.pausedForShadow && s.status !== 'ended') adapter?.play()
        return
      }
      set({
        shadowMode: true,
        shadowIndex: initialShadowIndex(s.units, s.currentMs),
        pausedForShadow: false,
        stickyUnit: null,
      })
      // 开自动跟读的话，趁着第一句还在播把模型加载掉（见 ensureEngine 的注释）
      void ensureEngine()
    },

    /**
     * 跳到第 index 句并播放。**调用方全是"用户主动选的"**——
     * 点全文里的句子、「重复本句」、生词本「回到原句」——所以这里设 sticky，
     * 让那一句照常停，哪怕按规则本该跳过。
     *
     * 自动推进（`shadowContinue`）走的是不设 sticky 的内部路径。
     */
    playUnit(index) {
      goToUnit(index, true)
    },

    shadowContinue() {
      const s = get()
      /**
       * 「继续」= 这一句读完了 → 揭开它（§4B.3）。
       *
       * **手动按空格 / 点「继续」和自动跟读检测到读完续播，走的是同一个函数**
       * （M1 §3.8 ④：自动续播就是调用手动的这个 `shadowContinue`，不是另一条路）。
       * 所以揭开挂在这里，两条路在结构上必然一致。
       *
       * 刻意**不挂在 `goToUnit` 上**：那个函数同时被「重复本句」和
       * 「回到原句」调用（sticky=true，都不该揭开），而且下面"已经是最后一句"
       * 那个分支根本不调它——挂过去会漏掉最后一句。
       */
      useMaskStore.getState().revealUnit(s.shadowIndex)

      const next = nextUnitIndex(s.units, s.shadowIndex)
      if (next < 0) {
        // 已经是最后一句：不再拦截，让它正常播到结尾
        set({ shadowIndex: -1, pausedForShadow: false, stickyUnit: null })
        syncVad()
        /**
         * ⚠️ **视频已经播完时不要再调 play()。**
         *
         * 真实的 YouTube 播放器在 `ENDED` 状态下收到播放指令会**从头重播**
         * （假播放器不会，所以这条在 E2E 里看不出来）。用户在最后一句按一下
         * 「继续」，整个视频跳回 0 重来——而他只是想确认自己读完了。
         * 揭开最后一句之后停在结尾就够了。
         *
         * 手动按空格 / 点「继续」和自动跟读续播走的是**同一个函数**，
         * 所以两条路一起覆盖到（M1 §3.8 ④）。
         */
        if (get().status !== 'ended') adapter?.play()
        return
      }
      goToUnit(next, false)
    },

    shadowRepeat() {
      const s = get()
      if (s.shadowIndex >= 0) get().playUnit(s.shadowIndex)
    },

    beginScrub() {
      set({ scrubbing: true })
    },

    endScrub(ms) {
      get().seek(ms)
      set({ scrubbing: false })
    },

    teardown() {
      stopTicker()
      adapter?.destroy()
      adapter = null
      lastTickMs = -1
      // 麦克风不能跟着页面一起漏掉：不 destroy 的话系统状态栏的
      // "正在使用麦克风"会一直亮着，而应用里已经没有任何界面对应它了
      dropEngine()
      // 没落盘的片段不留到下一个视频去（§6.2）；回听也得停掉，
      // 否则页面卸载之后那条录音还在响
      stopReview()
      useRecordingStore.getState().reset()
      set({
        videoId: null,
        status: 'idle',
        currentMs: 0,
        durationMs: 0,
        error: null,
        units: [],
        shadowIndex: -1,
        pausedForShadow: false,
        stickyUnit: null,
        vadStatus: 'off',
        vadNotice: null,
      })
    },
  }
})
