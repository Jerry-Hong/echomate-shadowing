import type { ShadowVadConfig } from './types'
import { sanitizeVadConfig, vadSilenceCountdownMs } from './vad-config'

/**
 * `PAUSED_FOR_SHADOW` 里那层 VAD 子状态机（v1 TDD §3.2）。
 *
 * ```
 * PAUSED_FOR_SHADOW
 *    └─(自动跟读开)─▶ WAIT_SPEECH ──检测到开口──▶ SPEAKING
 *                         │                          │ 检测到静音
 *                         │ 超时未开口               ▼
 *                         │                    SILENCE_COUNTDOWN
 *                         ▼                          │ 静音持续到 silenceMs
 *                  (提示 / 保持手动)                  ▼
 *                                               自动"继续" → PLAYING
 * ```
 *
 * **纯函数、不认识麦克风也不认识播放器**，这是刻意的：
 * 自动跟读的全部判断都要能拿假事件在 node 里跑（vitest 是 node 环境，
 * 没有 jsdom、更没有 AudioContext）。真机上验一遍"模型认不认得出人声"
 * 是 M4 干的事，这里验的是"认出来之后状态怎么走"——两件事，两层测试。
 *
 * ## 为什么用 `sync` 而不是 `enter` / `leave`
 *
 * "现在该不该听、该为哪一句听"是**从播放器状态推出来的**，不是一串开关事件。
 * 推导比开关可靠：手动继续、重复本句、关跟读、拖进度条、降级……每一条路
 * 都得记得调 `leave`，漏一条就残留上一句的判定（"上一句的说话结束"
 * 把下一句直接跳过去，而界面上完全看不出为什么）。
 * 改成每次状态变化都 `sync(当前该听哪一句)`，漏不掉——句号变了就必然重置。
 */

export type VadPhase =
  /** 不在等跟读：正在播、没开自动跟读、或已降级 */
  | 'idle'
  /** 停下来了，等你开口 */
  | 'wait_speech'
  /** 正在听你读 */
  | 'speaking'
  /** 你停了，倒计时中；再出声就回 speaking */
  | 'silence'
  /** 等太久没开口，退回手动。**本句内不再自动续播** */
  | 'timed_out'
  /**
   * 正在回听（我的 / 原声→我的）。**麦关、不续播、不超时**（v2-M4 §6.3）。
   *
   * 关麦不只是省电：外放回听时扬声器里的声音会被麦克风收回去、被当成
   * "用户在说话"，于是自动跟读会在用户只是在听的时候把视频续播走。
   * 关麦在结构上掐死这条回路。
   */
  | 'reviewing'
  /**
   * 录完或听完，**停在当前句等你决定**（§6.3，2026-10-15 定）。麦关、不续播。
   *
   * 为什么不回 `wait_speech`：那等于把"这句已经读完了"和"还没开始读"
   * 混成同一个状态。开着自动跟读时，用户听完随口一句"嗯"就会覆盖掉刚录的
   * 那条、还顺手把视频续播走——而他只是在听。
   *
   * 离开它只有：「继续」/ 空格、「重录」、再听一次，以及原有那四条
   * （拖进度条、关跟读、换视频、降级）——全部由 `sync` 推导出来。
   */
  | 'standby'

export interface AutoShadowState {
  phase: VadPhase
  /** 进入当前 phase 的时刻（ms）。超时与静音倒计时都从它起算 */
  since: number
  /** 正在为第几句监听；-1 = 没在监听 */
  unit: number
  /**
   * **这一次跟读**读完之后要不要自动续播（v2-M4 §6.3）。
   *
   * 它是**一次跟读的属性**，不是全局开关的同义词：
   *   · 开始新一次跟读时从 `config.enabled` 取（所以关着自动跟读时读完停下来，
   *     这正是"手动跟读也录"要的行为，§6.1）；
   *   · 「重录」那一遍**恒为 false**——重录就是为了再读一遍听效果，
   *     录完该让人先听，而不是立刻翻页（2026-10-15 定）。
   *
   * 存在 state 里而不是每次去读 config，是因为"重录这一遍"这个事实
   * 必须跨 tick 活着，而 config 里没有地方表达它。
   */
  autoContinue: boolean
}

export const IDLE_AUTO_SHADOW: AutoShadowState = {
  phase: 'idle',
  since: 0,
  unit: -1,
  autoContinue: false,
}

export type AutoShadowEvent =
  /** 播放器状态变了：现在该为第 `unit` 句监听（-1 = 不该监听） */
  | { type: 'sync'; unit: number; at: number }
  /** 以下三条来自 VAD 引擎 */
  | { type: 'speech-start'; at: number }
  | { type: 'speech-end'; at: number }
  | { type: 'misfire'; at: number }
  /** 播放器那个 200ms 轮询。倒计时和超时都靠它推进 */
  | { type: 'tick'; at: number }
  // ── v2-M4 回听 / 重录（§6.3）。三条都来自用户点的那几个按钮 ──
  /** 开始回听（「听我的」/「原声→我的」）。没停在任何句子上时是空操作 */
  | { type: 'review-start'; at: number }
  /** 回听播完了、或者用户点了「停」 */
  | { type: 'review-end'; at: number }
  /** 「重录」：这一句重来一遍，而且这一遍不自动续播 */
  | { type: 'rerecord'; at: number }

/** 状态机要播放器替它做的事。null = 什么都不用做 */
export type AutoShadowAction =
  /** 跟读完成，自动「继续」 */
  | 'continue'
  /** 等超时了，退回手动并给一句轻提示 */
  | 'timeout'
  | null

export interface AutoShadowStep {
  state: AutoShadowState
  action: AutoShadowAction
  /**
   * 这一跳**开始了新的一次跟读**：把这一句攒下的录音片段扔掉（v2-M4 §6.2）。
   *
   * **单独一个字段、不并进 `action`**：action 回答的是"替我做这件事**而不是**
   * 什么都不做"（续播 / 超时提示，互斥、一次最多一个），而这一条是
   * "顺便再说一句"——它和 action 可以同时成立，塞进同一个槽位就表达不了。
   *
   * 为什么由状态机说、而不是接线层自己猜：要分清"同一次跟读里的误触发"
   * 和"真的重来一次"。`misfire` 回到 `wait_speech` 是**同一次**
   * （咳一声不该把前半句扔掉），换一句、或回到同一句重读才是**新一次**。
   * 这个判断只有状态机做得准——它是唯一知道上一刻在哪个 phase、为哪一句的。
   *
   * 漏掉它的后果：同一句读第二遍时新片段接在上一遍后面，拼出来的 WAV 里
   * 那句话出现两遍，而"每句只保留最新一次"（§6.4）在用户眼里
   * 就是"重读一遍就该覆盖掉"。
   */
  newPass?: true
}

/** 这些 phase 下麦克风该是开着的；其余一律关掉（含超时之后） */
export function isListening(state: AutoShadowState): boolean {
  return state.phase === 'wait_speech' || state.phase === 'speaking' || state.phase === 'silence'
}

const NOTHING = (state: AutoShadowState): AutoShadowStep => ({ state, action: null })

/**
 * 这一句读完了（静音倒计时到）。两条岔路（v2-M4 §6.3）：
 *   · 这一遍会自动续播 → 交还控制权，让播放器播下一句（v1 行为，一个字不变）；
 *   · 不会（只开了录音、或者这一遍是重录）→ **停在当前句**等用户决定。
 *
 * 为什么不是回 `wait_speech`：见 `standby` 的注释。
 */
function finishPass(state: AutoShadowState, at: number): AutoShadowStep {
  return state.autoContinue
    ? { state: IDLE_AUTO_SHADOW, action: 'continue' }
    : { state: { ...state, phase: 'standby', since: at }, action: null }
}

export function stepAutoShadow(
  state: AutoShadowState,
  event: AutoShadowEvent,
  rawConfig: ShadowVadConfig,
): AutoShadowStep {
  const config = sanitizeVadConfig(rawConfig)

  switch (event.type) {
    case 'sync': {
      if (event.unit < 0) return NOTHING(IDLE_AUTO_SHADOW)
      /**
       * 还是同一句、而且已经在监听（或已超时）→ 原样不动。
       *
       * 这条是 `sync` 能被无脑反复调用的前提：每个 tick 都会 sync 一次，
       * 不做这个判断的话 `since` 每 200ms 重置一次，超时永远不会到。
       * 超时之后也保持 `timed_out`，否则会立刻重新开始等，
       * "不再等了"就成了空话。
       */
      if (state.unit === event.unit && state.phase !== 'idle') return NOTHING(state)
      /**
       * 走到这里一定是**新的一次跟读**：换了一句，或者回到同一句但上一刻
       * 根本没在听（phase 是 idle——「重复本句」、拖回这一句、关了再开）。
       * 所以顺便要求接线层把这一句攒着的录音片段扔掉（见 newPass 的注释）。
       */
      return {
        state: {
          phase: 'wait_speech',
          since: event.at,
          unit: event.unit,
          // 这一次跟读读完要不要续播，开始的这一刻就定下来（见 autoContinue 的注释）
          autoContinue: config.enabled,
        },
        action: null,
        newPass: true,
      }
    }

    case 'speech-start': {
      // 没在监听时来的事件一律丢掉——上一句的尾巴不能算进这一句
      if (!isListening(state)) return NOTHING(state)
      return NOTHING({ ...state, phase: 'speaking', since: event.at })
    }

    case 'speech-end': {
      // 只有"正在听"才谈得上说完了。silence 里再来一次 end 是引擎抖动，忽略
      if (state.phase !== 'speaking') return NOTHING(state)

      const countdown = vadSilenceCountdownMs(config.silenceMs)
      const next: AutoShadowState = { ...state, phase: 'silence', since: event.at }
      // silenceMs 钳到下限时倒计时是 0：不能干等下一个 tick，
      // 那会平白多出最多一个轮询周期的延迟，而且看起来像"卡了一下"
      return countdown <= 0 ? finishPass(state, event.at) : NOTHING(next)
    }

    case 'misfire': {
      /**
       * 引擎判定"这段太短，不算说话"（咳嗽、鼠标点击、椅子响）。
       * 回到等开口，并且**把等待时钟拨回零**——用户刚才确实发出了点动静，
       * 说明人在电脑前，这时候按原时钟把他判超时是冤枉的。
       */
      if (!isListening(state)) return NOTHING(state)
      return NOTHING({ ...state, phase: 'wait_speech', since: event.at })
    }

    /**
     * 开始回听。**麦克风由 isListening 自动收掉**，不需要在这里做别的。
     *
     * 没停在任何句子上（idle）时是空操作：那时既没有"当前句"可听，
     * 也没有任何状态需要保护。全文里点别的句子的麦克风图标走的也是这条路——
     * `unit` 一个字不动，所以当前跟读句和播放位置都不变（§6.1）。
     */
    case 'review-start': {
      if (state.phase === 'idle' || state.unit < 0) return NOTHING(state)
      return NOTHING({ ...state, phase: 'reviewing', since: event.at })
    }

    /** 听完了 / 点了停 → 停在当前句（§6.3）。没在回听时是空操作 */
    case 'review-end': {
      if (state.phase !== 'reviewing') return NOTHING(state)
      return NOTHING({ ...state, phase: 'standby', since: event.at })
    }

    /**
     * 「重录」：这一句重来一遍。
     *
     * 两件事一起发生：要求接线层扔掉上一遍的片段（`newPass`），
     * 并把这一遍的 `autoContinue` **钉死成 false**——录完停在当前句让人先听，
     * 不管自动跟读开没开（2026-10-15 定）。
     */
    case 'rerecord': {
      if (state.unit < 0) return NOTHING(state)
      return {
        state: { phase: 'wait_speech', since: event.at, unit: state.unit, autoContinue: false },
        action: null,
        newPass: true,
      }
    }

    case 'tick': {
      if (state.phase === 'wait_speech') {
        if (event.at - state.since < config.speechTimeoutMs) return NOTHING(state)
        /**
         * 不无限等下去：人走开了就关麦，别让应用看起来卡死（TDD §3.2 超时兜底）。
         *
         * 那句"退回手动"的轻提示**只在这一遍本来会自动续播时才给**：
         * 用户压根没开自动跟读（只开了录音，§6.1）时，"退回手动"这四个字
         * 只会让人以为坏了——他从来就在手动。
         */
        return {
          state: { ...state, phase: 'timed_out', since: event.at },
          action: state.autoContinue ? 'timeout' : null,
        }
      }

      if (state.phase === 'silence') {
        if (event.at - state.since < vadSilenceCountdownMs(config.silenceMs)) return NOTHING(state)
        return finishPass(state, event.at)
      }

      return NOTHING(state)
    }
  }
}
