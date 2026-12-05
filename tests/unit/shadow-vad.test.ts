import { describe, expect, it } from 'vitest'
import {
  IDLE_AUTO_SHADOW,
  isListening,
  stepAutoShadow,
  type AutoShadowAction,
  type AutoShadowEvent,
  type AutoShadowState,
} from '@shared/shadow-vad'
import { DEFAULT_VAD_CONFIG, VAD_LIMITS, vadSilenceCountdownMs } from '@shared/vad-config'
import type { ShadowVadConfig } from '@shared/types'

/**
 * 自动跟读子状态机（v1-M5）。
 *
 * **拿假 VAD 事件驱动**：真机上"模型认不认得出人声"是 M4 验的，
 * 这里验的是"认出来之后状态怎么走"。两件事分两层测，
 * 所以这一层不需要麦克风、不需要 AudioContext，在 node 里跑得飞快。
 */

const CONFIG: ShadowVadConfig = { ...DEFAULT_VAD_CONFIG, enabled: true }
const COUNTDOWN = vadSilenceCountdownMs(CONFIG.silenceMs)

/**
 * 一个小驱动器：按时间顺序喂事件，记下状态机要求做的每一件事。
 * 直接调 stepAutoShadow 也行，但一串测试写下来全是手工传 state，
 * 真正在验的那条时间线反而看不见了。
 */
class Driver {
  state: AutoShadowState = IDLE_AUTO_SHADOW
  readonly actions: AutoShadowAction[] = []
  /** 哪几跳要求"这一句开始新的一次跟读"（v2-M4 §6.2，记的是句号） */
  readonly newPasses: number[] = []

  constructor(private readonly config: ShadowVadConfig = CONFIG) {}

  send(event: AutoShadowEvent): this {
    const { state, action, newPass } = stepAutoShadow(this.state, event, this.config)
    this.state = state
    if (action !== null) this.actions.push(action)
    if (newPass) this.newPasses.push(state.unit)
    return this
  }

  /** 播放器每 200ms 会先 sync 再 tick，这里照搬那个顺序 */
  run(unit: number, at: number): this {
    return this.send({ type: 'sync', unit, at }).send({ type: 'tick', at })
  }

  get phase() {
    return this.state.phase
  }
}

describe('开口 → 读完 → 自动继续', () => {
  it('走完一整轮，最后要求「继续」', () => {
    const d = new Driver()

    // 播到句末停下：开始等用户开口
    d.send({ type: 'sync', unit: 3, at: 1000 })
    expect(d.phase).toBe('wait_speech')
    expect(isListening(d.state)).toBe(true)

    d.send({ type: 'speech-start', at: 1500 })
    expect(d.phase).toBe('speaking')

    // 还在说的时候，tick 不该做任何事
    d.send({ type: 'tick', at: 3000 })
    expect(d.actions).toEqual([])

    d.send({ type: 'speech-end', at: 4000 })
    expect(d.phase).toBe('silence')

    // 静音还不够久
    d.send({ type: 'tick', at: 4000 + COUNTDOWN - 1 })
    expect(d.actions).toEqual([])
    expect(d.phase).toBe('silence')

    d.send({ type: 'tick', at: 4000 + COUNTDOWN })
    expect(d.actions).toEqual(['continue'])
    // 续播之后回到"没在听"，麦克风该关掉
    expect(d.phase).toBe('idle')
    expect(isListening(d.state)).toBe(false)
  })

  it('倒计时中途又出声 → 回到「正在听」，不续播', () => {
    const d = new Driver()
      .send({ type: 'sync', unit: 0, at: 0 })
      .send({ type: 'speech-start', at: 100 })
      .send({ type: 'speech-end', at: 1000 })

    // 句中换气：还没数完就又开口了
    d.send({ type: 'speech-start', at: 1000 + COUNTDOWN - 10 })
    expect(d.phase).toBe('speaking')

    // 原来那条倒计时必须作废，不能到点了还触发
    d.send({ type: 'tick', at: 1000 + COUNTDOWN + 500 })
    expect(d.actions).toEqual([])

    d.send({ type: 'speech-end', at: 5000 }).send({ type: 'tick', at: 5000 + COUNTDOWN })
    expect(d.actions).toEqual(['continue'])
  })

  it('silenceMs 钳到下限（倒计时为 0）时，speech-end 当场就续播', () => {
    const tight: ShadowVadConfig = { ...CONFIG, silenceMs: VAD_LIMITS.silenceMs.min }
    expect(vadSilenceCountdownMs(tight.silenceMs)).toBe(0)

    // 干等下一个 tick 会平白多出最多一个轮询周期，看起来像"卡了一下"
    const d = new Driver(tight)
      .send({ type: 'sync', unit: 0, at: 0 })
      .send({ type: 'speech-start', at: 100 })
      .send({ type: 'speech-end', at: 900 })

    expect(d.actions).toEqual(['continue'])
    expect(d.phase).toBe('idle')
  })

  it('太短的动静（咳嗽、鼠标声）算误触发，不进入「正在听」也不续播', () => {
    const d = new Driver()
      .send({ type: 'sync', unit: 0, at: 0 })
      .send({ type: 'speech-start', at: 100 })
      .send({ type: 'misfire', at: 300 })

    expect(d.phase).toBe('wait_speech')
    expect(d.actions).toEqual([])

    // 而且等待时钟从误触发那一刻重新起算——人明明在电脑前，别冤枉他超时
    d.send({ type: 'tick', at: 300 + CONFIG.speechTimeoutMs - 1 })
    expect(d.actions).toEqual([])
    d.send({ type: 'tick', at: 300 + CONFIG.speechTimeoutMs })
    expect(d.actions).toEqual(['timeout'])
  })
})

describe('超时兜底：等不到开口也不能卡死', () => {
  it('超过 speechTimeoutMs 退回手动，并且不再自动续播', () => {
    const d = new Driver().send({ type: 'sync', unit: 2, at: 0 })

    d.send({ type: 'tick', at: CONFIG.speechTimeoutMs - 1 })
    expect(d.phase).toBe('wait_speech')

    d.send({ type: 'tick', at: CONFIG.speechTimeoutMs })
    expect(d.phase).toBe('timed_out')
    expect(d.actions).toEqual(['timeout'])
    // 退回手动 = 把麦克风关掉，不再占着
    expect(isListening(d.state)).toBe(false)
  })

  it('超时之后每 200ms 的 sync 不会把它重新拉回等待（否则"不再等"是空话）', () => {
    const d = new Driver().send({ type: 'sync', unit: 2, at: 0 })
    d.send({ type: 'tick', at: CONFIG.speechTimeoutMs })

    for (let t = CONFIG.speechTimeoutMs; t < CONFIG.speechTimeoutMs + 3000; t += 200) {
      d.run(2, t)
    }

    expect(d.phase).toBe('timed_out')
    // 只报过一次超时，不是每个 tick 都报一次
    expect(d.actions).toEqual(['timeout'])
  })

  it('超时之后再听到说话也不自动续播——本句已经交回手动了', () => {
    const d = new Driver().send({ type: 'sync', unit: 2, at: 0 })
    d.send({ type: 'tick', at: CONFIG.speechTimeoutMs })

    d.send({ type: 'speech-start', at: 20_000 })
      .send({ type: 'speech-end', at: 24_000 })
      .send({ type: 'tick', at: 24_000 + COUNTDOWN })

    expect(d.actions).toEqual(['timeout'])
  })

  /**
   * 回归点：`sync` 每个 tick 都会调一次。不判"还是同一句"的话
   * `since` 会被每 200ms 重置，超时**永远不会到**，
   * 而界面上只表现为"它就一直等着"——最难查的那类问题。
   */
  it('反复 sync 同一句不会把等待时钟重置', () => {
    const d = new Driver()
    for (let t = 0; t <= CONFIG.speechTimeoutMs; t += 200) d.run(7, t)
    expect(d.actions).toEqual(['timeout'])
  })
})

describe('手动通道优先：任何子状态下都能被打断', () => {
  // 手动「继续」/「重复本句」都会让 pausedForShadow 变 false，
  // 播放器随即 sync(-1)。VAD 不该再对这一句说一个字。
  const SUB_STATES: Array<{ name: string; arm: (d: Driver) => Driver }> = [
    { name: 'WAIT_SPEECH', arm: (d) => d.send({ type: 'sync', unit: 1, at: 0 }) },
    {
      name: 'SPEAKING',
      arm: (d) => d.send({ type: 'sync', unit: 1, at: 0 }).send({ type: 'speech-start', at: 500 }),
    },
    {
      name: 'SILENCE_COUNTDOWN',
      arm: (d) =>
        d
          .send({ type: 'sync', unit: 1, at: 0 })
          .send({ type: 'speech-start', at: 500 })
          .send({ type: 'speech-end', at: 2000 }),
    },
  ]

  for (const { name, arm } of SUB_STATES) {
    it(`${name} 下手动继续/重复本句 → 立刻停止监听，不再自动续播`, () => {
      const d = arm(new Driver())
      expect(isListening(d.state)).toBe(true)

      // 用户按了空格（或「重复本句」）：播放器不再停在句末
      d.send({ type: 'sync', unit: -1, at: 2100 })
      expect(d.phase).toBe('idle')
      expect(isListening(d.state)).toBe(false)

      // 关键：打断之前那句的尾巴不许再触发续播
      d.send({ type: 'speech-end', at: 2200 })
      d.send({ type: 'tick', at: 2200 + COUNTDOWN + 1000 })
      expect(d.actions).toEqual([])
    })
  }

  /**
   * 回归点：换句必须重置。
   * 不重置的话，上一句读到一半被手动跳过、下一句一停下来就收到
   * "上一句的 speech-end" → 直接跳过去，而界面上看不出任何原因。
   */
  it('换到下一句时重新开始等，而不是接着上一句的判定', () => {
    const d = new Driver()
      .send({ type: 'sync', unit: 1, at: 0 })
      .send({ type: 'speech-start', at: 500 })

    // 用户点了文本里的另一句：pausedForShadow 先变 false，再在新句停下
    d.send({ type: 'sync', unit: -1, at: 600 })
    d.send({ type: 'sync', unit: 5, at: 9000 })

    // autoContinue 跟着新的一次跟读一起定下来（v2-M4 §6.3）
    expect(d.state).toEqual({ phase: 'wait_speech', since: 9000, unit: 5, autoContinue: true })
    // 超时时钟也是从新句起算的
    d.send({ type: 'tick', at: 9000 + CONFIG.speechTimeoutMs - 1 })
    expect(d.actions).toEqual([])
  })

  it('没在监听时收到的 VAD 事件一律丢掉', () => {
    const d = new Driver()
      .send({ type: 'speech-start', at: 0 })
      .send({ type: 'speech-end', at: 100 })
      .send({ type: 'misfire', at: 200 })
      .send({ type: 'tick', at: 99_999 })

    expect(d.state).toBe(IDLE_AUTO_SHADOW)
    expect(d.actions).toEqual([])
  })
})

describe('降级 / 关掉自动跟读时的行为', () => {
  /**
   * 没权限、没麦克风、初始化失败都走同一条路：播放器算出来的
   * "该听哪一句"恒为 -1（vadStatus 不是 ready），于是状态机永远停在 idle，
   * 跟读退回 v0 手动，**一个字不差**。
   */
  it('拿不到麦克风时永远不进入监听，也永远不会自动续播', () => {
    const d = new Driver()

    // 模拟降级后的播放过程：停在句末、用户手动继续、再停在下一句
    for (let t = 0; t < 30_000; t += 200) d.run(-1, t)

    expect(d.state).toBe(IDLE_AUTO_SHADOW)
    expect(d.actions).toEqual([])
  })

  it('总开关关着时同样不监听（enabled=false 由播放器算成 unit=-1）', () => {
    const off: ShadowVadConfig = { ...CONFIG, enabled: false }
    const d = new Driver(off)
    for (let t = 0; t < 10_000; t += 200) d.run(-1, t)
    expect(d.actions).toEqual([])
  })
})

describe('配置脏了也不能把状态机卡住', () => {
  it('speechTimeoutMs 是 NaN 时按默认值走，而不是永远不超时', () => {
    const dirty = { ...CONFIG, speechTimeoutMs: NaN } as ShadowVadConfig
    const d = new Driver(dirty).send({ type: 'sync', unit: 0, at: 0 })

    d.send({ type: 'tick', at: DEFAULT_VAD_CONFIG.speechTimeoutMs })
    expect(d.actions).toEqual(['timeout'])
  })
})

/**
 * 一次跟读的**边界**（v2-M4 §6.2）。
 *
 * 录音是"从进入 wait_speech 到这一句结束之间所有片段拼起来"，所以
 * "从哪儿算新的一次"必须由状态机说准：判宽了会把咳嗽前的半句扔掉，
 * 判窄了会让同一句的两遍叠在一起（WAV 里那句话出现两遍）。
 */
describe('新一次跟读的边界（newPass）', () => {
  it('第一次停在某句上 = 新一次', () => {
    const d = new Driver().send({ type: 'sync', unit: 3, at: 0 })
    expect(d.newPasses).toEqual([3])
  })

  it('换一句 = 新一次', () => {
    const d = new Driver().send({ type: 'sync', unit: 3, at: 0 }).send({ type: 'sync', unit: 4, at: 1000 })
    expect(d.newPasses).toEqual([3, 4])
  })

  /**
   * ⚠️ **同一句里的误触发不算新一次**。
   * 算的话，咳一声就把刚读的前半句扔掉了——而用户什么都没做错。
   */
  it('同一句里 speech-start / misfire / 反复 sync 都不算新一次', () => {
    const d = new Driver().send({ type: 'sync', unit: 2, at: 0 })
    d.send({ type: 'speech-start', at: 100 })
    d.send({ type: 'misfire', at: 200 })
    // 播放器每 200ms sync 一次，这些都是同一次跟读
    for (let t = 400; t < 2000; t += 200) d.send({ type: 'sync', unit: 2, at: t })

    expect(d.newPasses).toEqual([2])
  })

  /**
   * 「重复本句」/ 拖回同一句：句号没变，但中间经过了 idle
   * （播放器那边 pausedForShadow 被清掉 → sync(-1)）。这**是**新一次——
   * 用户要重读这句，上一遍的片段不能留着接在后面（§6.4 每句只保留最新一次）。
   */
  it('回到同一句重读（中间经过 idle）= 新一次', () => {
    const d = new Driver().send({ type: 'sync', unit: 2, at: 0 })
    d.send({ type: 'speech-start', at: 100 })
    d.send({ type: 'speech-end', at: 1000 })
    // 用户点了「重复本句」：播放器先 sync(-1) 回 idle，再停在同一句上
    d.send({ type: 'sync', unit: -1, at: 1100 })
    d.send({ type: 'sync', unit: 2, at: 3000 })

    expect(d.newPasses).toEqual([2, 2])
    expect(d.phase).toBe('wait_speech')
  })

  it('读完自动续播到下一句，那一句也是新一次', () => {
    const d = new Driver().send({ type: 'sync', unit: 0, at: 0 })
    d.send({ type: 'speech-start', at: 100 })
    d.send({ type: 'speech-end', at: 1000 })
    d.send({ type: 'tick', at: 1000 + COUNTDOWN })
    expect(d.actions).toEqual(['continue'])

    // 播放器续播 → 停在下一句
    d.send({ type: 'sync', unit: 1, at: 5000 })
    expect(d.newPasses).toEqual([0, 1])
  })

  it('不该听的时候（unit=-1）不会要求新一次', () => {
    const d = new Driver()
    for (let t = 0; t < 2000; t += 200) d.send({ type: 'sync', unit: -1, at: t })
    expect(d.newPasses).toEqual([])
  })
})

/**
 * **回听 / 重录**（v2-M4 §6.3，第 3 步）。
 *
 * 两个新 phase，都**不开麦、不自动续播**：
 *   · `reviewing` 正在播（我的 / 原声→我的）
 *   · `standby`   录完或听完，停在当前句等你决定
 *
 * 为什么"听完"不能回 `wait_speech`（2026-10-15 Xixi 定）：那等于把"听完了"
 * 和"还没读"混成同一个状态。开着自动跟读时，用户听完随口一句"嗯"
 * 就会覆盖掉刚录的那条、还顺手把视频续播走——而他只是在听。
 */
describe('回听 / 重录（§6.3）', () => {
  /** 走到"停在某句、已经读完一遍"为止 */
  const readOnce = (d: Driver, unit = 2) => {
    d.send({ type: 'sync', unit, at: 0 })
    d.send({ type: 'speech-start', at: 100 })
    d.send({ type: 'speech-end', at: 1000 })
    return d
  }

  it('回听时麦克风是关的，而且不会自动续播', () => {
    const d = readOnce(new Driver())
    d.send({ type: 'review-start', at: 1100 })

    expect(d.phase).toBe('reviewing')
    expect(isListening(d.state)).toBe(false)
    // 倒计时早就该到了，但回听期间**不许**续播
    for (let t = 1200; t < 20_000; t += 200) d.send({ type: 'tick', at: t })
    expect(d.actions).toEqual([])
  })

  /**
   * 外放回听时扬声器里的声音会被麦克风收回去 → 被当成"用户在说话"。
   * 关麦在结构上掐死这条回路，所以飞在路上的语音事件也必须丢掉。
   */
  it('回听期间飞来的语音事件一律丢掉', () => {
    const d = readOnce(new Driver())
    d.send({ type: 'review-start', at: 1100 })
    d.send({ type: 'speech-start', at: 1200 })
    d.send({ type: 'speech-end', at: 2000 })

    expect(d.phase).toBe('reviewing')
    expect(d.actions).toEqual([])
  })

  it('听完（review-end）停在当前句，麦仍然关着，不回 wait_speech', () => {
    const d = readOnce(new Driver())
    d.send({ type: 'review-start', at: 1100 })
    d.send({ type: 'review-end', at: 3000 })

    expect(d.phase).toBe('standby')
    expect(isListening(d.state)).toBe(false)
    expect(d.state.unit).toBe(2)
    // 停在这儿不动：不续播、不超时、也不重新开始等你开口
    for (let t = 3200; t < 40_000; t += 200) d.send({ type: 'sync', unit: 2, at: t }).send({ type: 'tick', at: t })
    expect(d.phase).toBe('standby')
    expect(d.actions).toEqual([])
  })

  /**
   * 录完（倒计时到）而自动跟读**没开**时也停在 standby，不是回 wait_speech。
   * 这条和上一条是同一个决定的两半：手动跟读也录（§6.1），读完停着等你。
   */
  it('自动跟读关着时读完一句：停在 standby，不续播也不重新等开口', () => {
    const off: ShadowVadConfig = { ...CONFIG, enabled: false }
    const d = readOnce(new Driver(off))

    d.send({ type: 'tick', at: 1000 + COUNTDOWN })
    expect(d.actions).toEqual([])
    expect(d.phase).toBe('standby')
    expect(isListening(d.state)).toBe(false)
  })

  it('自动跟读开着时读完一句：照常续播（v1 行为一个字不变）', () => {
    const d = readOnce(new Driver())
    d.send({ type: 'tick', at: 1000 + COUNTDOWN })
    expect(d.actions).toEqual(['continue'])
    expect(d.state).toEqual(IDLE_AUTO_SHADOW)
  })

  /**
   * 「重录」这一遍**恒不自动续播**（2026-10-15 Xixi 定），不管自动跟读开没开：
   * 重录的目的就是"再读一遍看看效果"，录完该让人先听，而不是立刻翻页。
   */
  it('重录：回到等你开口、要求清掉旧片段，而且这一遍录完停在 standby', () => {
    const d = readOnce(new Driver()) // 自动跟读是开着的
    d.send({ type: 'review-start', at: 1100 })
    d.send({ type: 'rerecord', at: 2000 })

    expect(d.phase).toBe('wait_speech')
    expect(isListening(d.state)).toBe(true)
    expect(d.newPasses).toEqual([2, 2]) // 第一次停下 + 重录
    expect(d.state.unit).toBe(2)

    // 读完：停在当前句，**没有** continue
    d.send({ type: 'speech-start', at: 2100 })
    d.send({ type: 'speech-end', at: 3000 })
    d.send({ type: 'tick', at: 3000 + COUNTDOWN })
    expect(d.actions).toEqual([])
    expect(d.phase).toBe('standby')
  })

  it('重录之后换到下一句，自动续播恢复（autoContinue 是一次跟读的属性，不是全局的）', () => {
    const d = readOnce(new Driver())
    d.send({ type: 'rerecord', at: 2000 })
    d.send({ type: 'speech-start', at: 2100 })
    d.send({ type: 'speech-end', at: 3000 })
    d.send({ type: 'tick', at: 3000 + COUNTDOWN })
    expect(d.actions).toEqual([])

    // 用户按「继续」→ 播放器停在下一句
    d.send({ type: 'sync', unit: -1, at: 4000 })
    d.send({ type: 'sync', unit: 3, at: 5000 })
    d.send({ type: 'speech-start', at: 5100 })
    d.send({ type: 'speech-end', at: 6000 })
    d.send({ type: 'tick', at: 6000 + COUNTDOWN })
    expect(d.actions).toEqual(['continue'])
  })

  /**
   * standby / reviewing 的**离开方式**。四条路全靠 `sync` 推导，
   * 不靠"记得调 leave"——这是 §6.3 要求的那条设计。
   */
  it.each([
    ['按「继续」换到下一句', 3],
    ['拖进度条 / 关跟读 / 换视频（不该听了）', -1],
  ])('standby 能通过 %s 离开，不残留', (_name, unit) => {
    const d = readOnce(new Driver())
    d.send({ type: 'review-start', at: 1100 })
    d.send({ type: 'review-end', at: 3000 })
    expect(d.phase).toBe('standby')

    d.send({ type: 'sync', unit, at: 4000 })
    expect(d.phase).toBe(unit < 0 ? 'idle' : 'wait_speech')
  })

  it('reviewing 直接被换句 / 不该听打断时也不残留', () => {
    for (const unit of [3, -1]) {
      const d = readOnce(new Driver())
      d.send({ type: 'review-start', at: 1100 })
      d.send({ type: 'sync', unit, at: 2000 })
      expect(d.phase).toBe(unit < 0 ? 'idle' : 'wait_speech')
    }
  })

  it('同一句反复 sync 不会把 standby / reviewing 冲掉（每 200ms 一次）', () => {
    const d = readOnce(new Driver())
    d.send({ type: 'review-start', at: 1100 })
    for (let t = 1200; t < 5000; t += 200) d.send({ type: 'sync', unit: 2, at: t })
    expect(d.phase).toBe('reviewing')

    d.send({ type: 'review-end', at: 5000 })
    for (let t = 5200; t < 9000; t += 200) d.send({ type: 'sync', unit: 2, at: t })
    expect(d.phase).toBe('standby')
  })

  it('没停在任何句子上（idle）时，review-start / rerecord 都是空操作', () => {
    const d = new Driver()
    d.send({ type: 'review-start', at: 100 })
    expect(d.state).toEqual(IDLE_AUTO_SHADOW)
    d.send({ type: 'rerecord', at: 200 })
    expect(d.state).toEqual(IDLE_AUTO_SHADOW)
    expect(d.newPasses).toEqual([])
  })

  it('没在回听时 review-end 是空操作（不会把 wait_speech 变成 standby）', () => {
    const d = new Driver().send({ type: 'sync', unit: 1, at: 0 })
    d.send({ type: 'review-end', at: 100 })
    expect(d.phase).toBe('wait_speech')
    expect(isListening(d.state)).toBe(true)
  })

  /**
   * 自动跟读关着时等太久：照样关麦（不白占着麦克风），但**不报**那句
   * "退回手动"的轻提示——用户根本没开自动，那句话只会让人以为坏了。
   */
  it('自动跟读关着时超时：关麦但不给"退回手动"的提示', () => {
    const off: ShadowVadConfig = { ...CONFIG, enabled: false }
    const d = new Driver(off).send({ type: 'sync', unit: 0, at: 0 })

    d.send({ type: 'tick', at: CONFIG.speechTimeoutMs })
    expect(d.phase).toBe('timed_out')
    expect(isListening(d.state)).toBe(false)
    expect(d.actions).toEqual([])
  })
})

/**
 * 词典朗读与跟读的互斥（v2.1-M2-5，TDD §5.4b）。
 *
 * ## 这组用例防的是什么
 *
 * 跟读模式停在某一句时 VAD 正开着麦等你开口。这时候点词典的朗读按钮，
 * 外放的声音会被麦收回去，于是：
 *   ① 被判成"你开口了" → 读完静音 → 倒计时到 → **视频自己翻页**；
 *   ② 同一段声音被写进这一句的录音（录音的音频就来自 VAD 引擎回调，
 *      `player.ts` 里那行 `collect(videoId, unit, audio)`）；
 *   ③ 状态机判成"开始了新的一次跟读"，**把已经攒下的录音片段扔掉**。
 *
 * 解法是**复用 `reviewing`**，不新增状态：朗读前 `review-start`、读完 `review-end`。
 * 所以状态机这一侧一行都没改，这组用例钉的是"朗读走的确实是这条路"。
 *
 * ⚠️ 录音那一条（②）在这一层能验到的是 **`isListening` 为 false**——
 * 录音的音频只在麦开着时才流得过来，麦关了 `collect` 根本不会被调用。
 * "麦克风真的没收到声音"只有真机能证明，列在待本机执行里。
 */
describe('朗读期间不许自动续播、不许录音（§5.4b）', () => {
  const pausedAndListening = (d: Driver, unit = 2) => {
    d.send({ type: 'sync', unit, at: 0 })
    return d
  }

  it('朗读期间：麦是关的', () => {
    const d = pausedAndListening(new Driver())
    expect(isListening(d.state)).toBe(true) // 朗读之前确实开着麦

    d.send({ type: 'review-start', at: 100 })
    expect(isListening(d.state), '朗读期间麦必须是关的，否则朗读声会被录进去').toBe(false)
  })

  it('朗读声被收进去也不会触发自动续播', () => {
    const d = pausedAndListening(new Driver())
    d.send({ type: 'review-start', at: 100 })

    // 朗读的声音进了麦：开口 → 读完 → 静音倒计时该到了
    d.send({ type: 'speech-start', at: 200 })
    d.send({ type: 'speech-end', at: 1500 })
    for (let t = 1600; t < 20_000; t += 200) d.send({ type: 'tick', at: t })

    expect(d.actions, '朗读期间视频不许自己翻页').toEqual([])
  })

  /**
   * ⚠️⚠️ **阳性对照。** 少了这条，上面两条在"状态机根本没接上"时同样是绿的
   * ——那时候什么事件都不起作用，`actions` 自然是空的。
   */
  it('阳性对照：不发 review-start 时，同一串事件**真的会**续播', () => {
    const d = pausedAndListening(new Driver())

    d.send({ type: 'speech-start', at: 200 })
    d.send({ type: 'speech-end', at: 1500 })
    for (let t = 1600; t < 20_000; t += 200) d.send({ type: 'tick', at: t })

    expect(d.actions, '这串事件本来就该触发自动续播').toContain('continue')
  })

  it('朗读结束后停在当前句，不会凭空续播，也不会超时', () => {
    const d = pausedAndListening(new Driver())
    d.send({ type: 'review-start', at: 100 })
    d.send({ type: 'review-end', at: 3000 })

    expect(isListening(d.state)).toBe(false)
    for (let t = 3200; t < 40_000; t += 200) d.send({ type: 'sync', unit: 2, at: t }).send({ type: 'tick', at: t })
    expect(d.actions).toEqual([])
  })

  /** 播放中查词朗读：没停在任何句子上，review-start 是空操作，麦本来就没开 */
  it('播放中朗读：本来就没开麦，什么都不会发生', () => {
    const d = new Driver()
    d.send({ type: 'sync', unit: -1, at: 0 })
    expect(isListening(d.state)).toBe(false)

    d.send({ type: 'review-start', at: 100 })
    d.send({ type: 'review-end', at: 2000 })
    expect(d.actions).toEqual([])
  })
})

