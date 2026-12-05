import { describe, expect, it } from 'vitest'
import {
  initialShadowIndex,
  isSpeechUnit,
  nextUnitIndex,
  reachedUnitEnd,
  unitsEndedBetween,
} from '@shared/shadow'
import type { ShadowUnit } from '@shared/types'

function u(index: number, startMs: number, endMs: number): ShadowUnit {
  return { index, text: `s${index}`, startMs, endMs }
}

// 三句，中间留了空隙（2000-2500、4000-5000 没人说话）
const units = [u(0, 0, 2000), u(1, 2500, 4000), u(2, 5000, 7000)]

describe('reachedUnitEnd', () => {
  it('还没到末尾时不触发', () => {
    expect(reachedUnitEnd(units, 0, 0)).toBe(false)
    expect(reachedUnitEnd(units, 0, 1999)).toBe(false)
  })

  it('到达或越过末尾时触发', () => {
    expect(reachedUnitEnd(units, 0, 2000)).toBe(true)
    // 200ms 轮询必然会越过一点，越过也要算到
    expect(reachedUnitEnd(units, 0, 2180)).toBe(true)
  })

  it('index 为 -1（没在跟读）时永远不触发', () => {
    expect(reachedUnitEnd(units, -1, 999_999)).toBe(false)
  })

  it('index 越界时不崩溃也不触发', () => {
    expect(reachedUnitEnd(units, 99, 999_999)).toBe(false)
    expect(reachedUnitEnd([], 0, 999_999)).toBe(false)
  })
})

describe('nextUnitIndex', () => {
  it('推进到下一句', () => {
    expect(nextUnitIndex(units, 0)).toBe(1)
    expect(nextUnitIndex(units, 1)).toBe(2)
  })

  it('最后一句之后返回 -1，表示不再拦截', () => {
    expect(nextUnitIndex(units, 2)).toBe(-1)
  })

  it('从"没在跟读"推进到第一句', () => {
    expect(nextUnitIndex(units, -1)).toBe(0)
  })

  it('空文本返回 -1', () => {
    expect(nextUnitIndex([], 0)).toBe(-1)
  })
})

describe('initialShadowIndex', () => {
  it('从当前位置所在的句子开始跟读', () => {
    expect(initialShadowIndex(units, 1000)).toBe(0)
    expect(initialShadowIndex(units, 3000)).toBe(1)
    expect(initialShadowIndex(units, 6000)).toBe(2)
  })

  it('句间空隙里算作上一句，不会跳过没读完的那句', () => {
    expect(initialShadowIndex(units, 2200)).toBe(0)
  })

  /**
   * 回归点：第一句开始前（片头音乐）位置解析出来是 -1，
   * 直接拿去做边界判断会永远不成立——开了跟读模式却毫无反应。
   */
  it('位置还在第一句之前时落到第 0 句，而不是 -1', () => {
    expect(initialShadowIndex([u(0, 1570, 5000)], 0)).toBe(0)
    expect(initialShadowIndex([u(0, 1570, 5000)], 1569)).toBe(0)
  })

  it('没有字幕时返回 -1', () => {
    expect(initialShadowIndex([], 1000)).toBe(-1)
  })
})

/**
 * BACKLOG 第 14 条（设计原则）：跟读只在**有英语语音**处停顿。
 * 自动跟读时尤其要紧——非语音段停下来等开口，等的是一个永远不会来的跟读。
 */
describe('isSpeechUnit', () => {
  const unit = (text: string): ShadowUnit => ({ index: 0, text, startMs: 0, endMs: 1 })

  it('正常句子算有语音', () => {
    expect(isSpeechUnit(unit('And that is how it started.'))).toBe(true)
  })

  it.each(['[Music]', '[Applause]', '(Laughter)', '♪ ♪', '♪♪♪', '>>', '[Applause] [Music]'])(
    '只有非语音标记的单元（%s）不算有语音',
    (text) => {
      expect(isSpeechUnit(unit(text))).toBe(false)
    },
  )

  it('句子里夹着标记时仍算有语音——话还在，不能整句跳过', () => {
    expect(isSpeechUnit(unit('[Music] Stay hungry, stay foolish.'))).toBe(true)
    expect(isSpeechUnit(unit('>> So I went back.'))).toBe(true)
  })

  it('空文本和不存在的单元都不算有语音', () => {
    expect(isSpeechUnit(unit(''))).toBe(false)
    expect(isSpeechUnit(unit('   '))).toBe(false)
    expect(isSpeechUnit(undefined)).toBe(false)
  })

  it('只剩标点的单元不算有语音', () => {
    expect(isSpeechUnit(unit('—'))).toBe(false)
    expect(isSpeechUnit(unit('...'))).toBe(false)
  })
})

describe('跟读一整轮的推进顺序', () => {
  it('逐句推进，到末尾后停止拦截', () => {
    let index = initialShadowIndex(units, 0)
    const visited: number[] = []

    // 模拟：播到句末 → 继续 → 播到句末 → …
    while (index >= 0) {
      visited.push(index)
      expect(reachedUnitEnd(units, index, units[index].endMs)).toBe(true)
      index = nextUnitIndex(units, index)
    }

    expect(visited).toEqual([0, 1, 2])
  })
})

/**
 * 「边听边揭」在普通播放下靠它判断该揭开谁（v2-M2 §4B.3）。
 *
 * ⚠️ 这个函数**只管区间**，不管"这一段是不是连续播过去的"——
 * 那条由 store/player.ts 的 lastTickMs 负责。拖进度条跳过的区间同样满足
 * 区间条件，而那些句子用户根本没听过。两边职责分清楚了才好各自测。
 */
describe('unitsEndedBetween', () => {
  it('跨过一句的句末就算这一句播完了', () => {
    expect(unitsEndedBetween(units, 1800, 2100)).toEqual([0])
  })

  it('一跳跨过好几句时全都算（卡顿后补上的那一跳）', () => {
    expect(unitsEndedBetween(units, 0, 7000)).toEqual([0, 1, 2])
  })

  it('左开右闭：endMs 等于右边界算播完，等于左边界不重复算', () => {
    // 恰好停在 2000 这一跳：第 0 句算播完
    expect(unitsEndedBetween(units, 1900, 2000)).toEqual([0])
    // 下一跳从 2000 起，不能把第 0 句再算一次
    expect(unitsEndedBetween(units, 2000, 2400)).toEqual([])
  })

  it('还没到任何句末时返回空', () => {
    expect(unitsEndedBetween(units, 0, 1999)).toEqual([])
    expect(unitsEndedBetween(units, 2100, 2400)).toEqual([])
  })

  it('区间为空或往回走时返回空（往回拖不会把中间那段重算一遍）', () => {
    expect(unitsEndedBetween(units, 3000, 3000)).toEqual([])
    expect(unitsEndedBetween(units, 5000, 1000)).toEqual([])
  })

  /**
   * 最后一句的 endMs 可能**不小于**视频总长，永远等不到
   * "播放位置超过它"的那一跳。播到底时右边界放开到 +∞。
   */
  it('右边界传 Infinity 时把剩下的都算播完（视频播到结尾）', () => {
    expect(unitsEndedBetween(units, 6000, Number.POSITIVE_INFINITY)).toEqual([2])
    expect(unitsEndedBetween(units, 1900, Number.POSITIVE_INFINITY)).toEqual([0, 1, 2])
  })

  it('最后一句结束时间等于视频总长时，不放开右边界就会漏掉它', () => {
    const atEdge = [u(0, 0, 5000), u(1, 5000, 10_000)]
    // 播放位置最多到 10000，闭区间右边界取 10000 时它是算到的……
    expect(unitsEndedBetween(atEdge, 9800, 10_000)).toEqual([1])
    // ……但超出总长的那种（endMs > 总长）就只能靠 Infinity
    const beyond = [u(0, 0, 5000), u(1, 5000, 10_500)]
    expect(unitsEndedBetween(beyond, 9800, 10_000)).toEqual([])
    expect(unitsEndedBetween(beyond, 9800, Number.POSITIVE_INFINITY)).toEqual([1])
  })

  it('空数组不崩', () => {
    expect(unitsEndedBetween([], 0, 10_000)).toEqual([])
  })
})
