import { describe, expect, it } from 'vitest'
import { createSpeaker, estimateSpeechMs, pickVoice, speechText } from '../../src/speech/speak'

/**
 * 离线朗读的判断部分（v2.1-M2-5，TDD §5.4）。
 *
 * ⚠️ 这一层**验不到"好不好听"**（§2.4：听感断言验不到）。
 * 能验的是：选中了哪个语音、读的是哪串文本、麦克风有没有按时关上和打开。
 * "能不能用来跟读"只有人耳能判，列在待本机执行里。
 */

const voice = (lang: string, name = lang): SpeechSynthesisVoice =>
  ({ lang, name }) as SpeechSynthesisVoice

describe('pickVoice', () => {
  it('优先 en-US', () => {
    const v = pickVoice([voice('zh-CN'), voice('en-GB'), voice('en-US')])
    expect(v?.lang).toBe('en-US')
  })

  it('没有 en-US 就用 en-GB', () => {
    expect(pickVoice([voice('zh-CN'), voice('en-AU'), voice('en-GB')])?.lang).toBe('en-GB')
  })

  it('都没有就用任何一个英文语音', () => {
    expect(pickVoice([voice('zh-CN'), voice('en-AU')])?.lang).toBe('en-AU')
  })

  it('下划线写法也认（en_US）', () => {
    expect(pickVoice([voice('en_US')])?.lang).toBe('en_US')
  })

  /** ⚠️ 没有英文语音时返回 null，界面要**如实说**，不许静默失败（§5.4） */
  it('一个英文语音都没有 → null', () => {
    expect(pickVoice([voice('zh-CN'), voice('ja-JP')])).toBeNull()
  })

  /** getVoices() 第一次调用常常返回空数组，要等 voiceschanged */
  it('空列表 → null（不是抛）', () => {
    expect(pickVoice([])).toBeNull()
  })
})

describe('speechText', () => {
  /** 合成器对 U+2019 的处理不一致，有的会读成 "right single quotation mark" */
  it('弯撇号归一成直撇号', () => {
    expect(speechText('it’s')).toBe("it's")
  })

  it('压掉多余空白', () => {
    expect(speechText('  ice   cream  ')).toBe('ice cream')
  })
})

/**
 * ⚠️⚠️ **兜底等待必须按文本长度估，不能用固定时长**（Xixi 2026-11-05 指出）。
 *
 * 估短了比没有还糟：整句朗读读到一半麦就重新打开，后半句被麦收进去
 * ——正是这套机制要防的那件事，只换了个触发方式。
 */
describe('estimateSpeechMs', () => {
  it('越长等越久', () => {
    expect(estimateSpeechMs('a long sentence here')).toBeGreaterThan(estimateSpeechMs('hi'))
  })

  it('短词也有一个下限（别一出声就超时）', () => {
    expect(estimateSpeechMs('hi')).toBeGreaterThanOrEqual(1_500)
  })

  /**
   * 一个真实长度的整句：估出来必须**明显长过**它实际要读的时间。
   * 这一句 86 个字符，正常语速读完约 5~6 秒。
   */
  it('整句的估算留足余量', () => {
    const sentence = 'You have to trust that the dots will somehow connect in your future, okay?'
    expect(estimateSpeechMs(sentence)).toBeGreaterThan(8_000)
  })

  it('再长也有上限（卡住时不至于把麦关一分钟以上）', () => {
    expect(estimateSpeechMs('x'.repeat(10_000))).toBeLessThanOrEqual(60_000)
  })
})

// ---------------------------------------------------------------------------

/** 假的合成器：记录调用，手动触发 onend / onerror */
function harness() {
  const spoken: string[] = []
  const made: SpeechSynthesisUtterance[] = []
  const cancels: number[] = []
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let nextTimer = 1
  const events: string[] = []

  const speaker = createSpeaker({
    synth: {
      cancel: () => cancels.push(1),
      speak: (u: SpeechSynthesisUtterance) => spoken.push(u.text),
    } as unknown as SpeechSynthesis,
    makeUtterance: (text) => {
      const u = { text } as SpeechSynthesisUtterance
      made.push(u)
      return u
    },
    onStart: () => events.push('start'),
    onEnd: () => events.push('end'),
    setTimer: (fn, ms) => {
      const id = nextTimer++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimer: (id) => void timers.delete(id),
  })

  return {
    speaker,
    spoken,
    cancels,
    events,
    /** 当前还活着的那个兜底定时器的时长 */
    pendingMs: () => [...timers.values()].map((t) => t.ms),
    fireTimers: () => {
      for (const t of [...timers.values()]) t.fn()
    },
    /** 触发第 i 次朗读（默认最后一次）的 onend */
    end: (i = made.length - 1) => made[i]?.onend?.({} as SpeechSynthesisEvent),
    error: (i = made.length - 1) => made[i]?.onerror?.({} as SpeechSynthesisErrorEvent),
  }
}

describe('朗读控制器：麦克风必须恰好开一次、关一次', () => {
  it('读完一次：start 一次、end 一次', () => {
    const h = harness()
    h.speaker.speak('hello')
    expect(h.events).toEqual(['start'])
    h.end()
    expect(h.events).toEqual(['start', 'end'])
  })

  /**
   * ⚠️ `onend`、`onerror`、兜底定时器三条路都可能回来。
   * `end` 多发一次会把别人（比如回听）刚关上的麦提前打开。
   */
  it('onend 之后兜底定时器再响，不会多发一次 end', () => {
    const h = harness()
    h.speaker.speak('hello')
    h.end()
    h.fireTimers()
    expect(h.events.filter((e) => e === 'end')).toHaveLength(1)
  })

  it('onerror 也算结束，麦要恢复', () => {
    const h = harness()
    h.speaker.speak('hello')
    h.error()
    expect(h.events).toEqual(['start', 'end'])
  })

  /** macOS 上 utterance 卡住不触发 onend 是已知毛病，兜底必须把麦放回来 */
  it('onend 永远不来时，兜底定时器把麦恢复', () => {
    const h = harness()
    h.speaker.speak('hello')
    expect(h.events).toEqual(['start'])
    h.fireTimers()
    expect(h.events).toEqual(['start', 'end'])
  })

  /**
   * ⚠️⚠️ Xixi 2026-11-05 点名要的：**长句在估算时长内不许提前恢复麦克风**。
   * 兜底定时器的时长要跟着文本走，而不是一个固定值。
   */
  it('长句的兜底时长明显长过短词（不会读到一半就开麦）', () => {
    const h1 = harness()
    h1.speaker.speak('hi')
    const short = h1.pendingMs()[0]

    const h2 = harness()
    h2.speaker.speak('You have to trust that the dots will somehow connect in your future, okay?')
    const long = h2.pendingMs()[0]

    expect(long).toBeGreaterThan(short * 3)
    // 而且在短词那个时长上，长句的定时器**还没到期**
    expect(long).toBeGreaterThan(short)
  })

  /**
   * ⚠️ 朗读中再点一次发音 / 点别的词（Xixi 2026-11-05 点名要的）：
   * 先 cancel 上一次，而且 **end 只发一次**——不是两次，也不是零次。
   */
  it('读到一半再点一次：cancel 旧的，end 恰好一次，然后重新 start', () => {
    const h = harness()
    h.speaker.speak('first')
    h.speaker.speak('second')

    expect(h.spoken).toEqual(['first', 'second'])
    /*
      `speak()` 每次都无条件调一次 `synth.cancel()`，哪怕当前没有在读——
      浏览器的队列里可能还压着别人排进去的 utterance，不清的话会先把那条读出来。
      所以这里不断言"恰好一次"。
    */
    expect(h.cancels.length).toBeGreaterThanOrEqual(1)
    // start end start —— 中间那次 end 是收掉第一次的
    expect(h.events).toEqual(['start', 'end', 'start'])
  })

  /**
   * ⚠️ `cancel()` 之后，被打断那次的 `onend` **还是会回来一下**（规范如此）。
   * 它回来时这一轮已经收过尾了，不许再发一次 end——否则第二次朗读才刚开始，
   * 麦就被打开了。
   */
  it('被打断的那次，它的 onend 迟到回来也不算数', () => {
    const h = harness()
    h.speaker.speak('first')
    h.speaker.speak('second')
    h.end(0) // 第一次那个 utterance 的 onend 迟到回来
    expect(h.events).toEqual(['start', 'end', 'start'])
  })

  it('旧那次的兜底定时器被清掉了，不会在新那次读到一半时开麦', () => {
    const h = harness()
    h.speaker.speak('first')
    h.speaker.speak('second')
    // 只剩第二次那一个定时器
    expect(h.pendingMs()).toHaveLength(1)
  })

  it('cancel：麦恢复，而且再 cancel 一次不会重复发', () => {
    const h = harness()
    h.speaker.speak('hello')
    h.speaker.cancel()
    h.speaker.cancel()
    expect(h.events.filter((e) => e === 'end')).toHaveLength(1)
  })

  it('没在读的时候 cancel 是空操作', () => {
    const h = harness()
    h.speaker.cancel()
    expect(h.events).toEqual([])
  })

  it('空文本不朗读，也不碰麦克风', () => {
    const h = harness()
    h.speaker.speak('   ')
    expect(h.spoken).toEqual([])
    expect(h.events).toEqual([])
  })
})

/*
 * 这里曾有「在线真人音频：和离线朗读共用一套收尾」一组 7 条（speakOrPlay / playAudio），
 * v2.1-M7-5e 随功能一起删了（ADR-8）。朗读只剩 speak 这一条路，收尾机制由上面那组管。
 */
