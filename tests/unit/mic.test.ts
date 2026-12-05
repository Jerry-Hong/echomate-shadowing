import { describe, expect, it } from 'vitest'
import { micFailureMessage, type MicFailureKind, type MicNeed } from '@shared/mic'

/**
 * 降级文案（v1 §3.6 + v2-M4 §6.2）。
 *
 * 这几句话是"安静回退但不沉默"的全部内容：自动跟读 / 录音用不了的时候，
 * 跟读体验退回手动一个字不差，但必须说清楚**为什么**、以及**什么不能用了**。
 * 说错的代价很具体：只开了录音的人看到"自动跟读不可用，已切换为手动"，
 * 会去找一个他从没开过的开关。
 */

const AUTO: MicNeed = { auto: true, record: false }
const RECORD: MicNeed = { auto: false, record: true }
const BOTH: MicNeed = { auto: true, record: true }

describe('micFailureMessage', () => {
  it('只开自动跟读：说自动跟读不可用、已切换为手动', () => {
    expect(micFailureMessage('permission', AUTO)).toBe(
      '没有麦克风权限，自动跟读不可用，已切换为手动。',
    )
  })

  /** ⚠️ 只开录音时**不许**提自动跟读——用户从来没开过它 */
  it('只开录音：只说录音不可用，一个字都不提自动跟读', () => {
    const msg = micFailureMessage('permission', RECORD)
    expect(msg).toBe('没有麦克风权限，跟读录音不可用，这一句不会被录下来。')
    expect(msg).not.toContain('自动跟读')
    expect(msg).not.toContain('已切换为手动')
  })

  it('两个都开：两样都说，并且说清跟读退回手动', () => {
    const msg = micFailureMessage('device', BOTH)
    expect(msg).toContain('没找到可用的麦克风')
    expect(msg).toContain('自动跟读和跟读录音都不可用')
    expect(msg).toContain('跟读已切换为手动')
  })

  it('三个原因各有各的说法，不会混成一句含糊的话', () => {
    const kinds: MicFailureKind[] = ['permission', 'device', 'init']
    const texts = kinds.map((k) => micFailureMessage(k, AUTO))
    expect(new Set(texts).size).toBe(3)
    expect(texts[0]).toContain('权限')
    expect(texts[1]).toContain('麦克风')
    expect(texts[2]).toContain('语音检测启动失败')
  })

  it('每一种组合都是一句完整的话（有原因、有后果、有句号）', () => {
    for (const need of [AUTO, RECORD, BOTH, { auto: false, record: false }]) {
      for (const kind of ['permission', 'device', 'init'] as MicFailureKind[]) {
        const msg = micFailureMessage(kind, need)
        expect(msg.endsWith('。'), msg).toBe(true)
        expect(msg).toContain('，')
        expect(msg.length).toBeGreaterThan(10)
      }
    }
  })
})
