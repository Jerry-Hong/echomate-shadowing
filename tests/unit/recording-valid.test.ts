import { describe, expect, it } from 'vitest'
import { hasValidRecording, isRecordingValid } from '@shared/recording'
import type { RecordingEntry, ShadowUnit } from '@shared/types'

/**
 * 断句变了之后，旧录音还算不算数（v2-M4 §6.4 最后一条）。
 *
 * 这件事没有界面提示、也不会报错：判错了就是把**别人那句**的录音
 * 播给用户听，而用户只会以为自己读错了、或者录音功能坏了。
 */

const unit = (index: number, text: string, startMs: number): ShadowUnit => ({
  index,
  text,
  startMs,
  endMs: startMs + 2000,
})

const entry = (patch: Partial<RecordingEntry> = {}): RecordingEntry => ({
  unitIndex: 1,
  bytes: 100,
  durationMs: 1800,
  startMs: 5000,
  endMs: 7000,
  text: 'You can watch this video here.',
  segSig: 'v6:500',
  createdAt: 1,
  ...patch,
})

const UNITS: ShadowUnit[] = [
  unit(0, 'About a month ago, I showed how I pack.', 100),
  unit(1, 'You can watch this video here.', 5000),
  unit(2, 'But one of the most frequent comments was this.', 7100),
]

describe('isRecordingValid', () => {
  it('文本和起点都一致 → 有效', () => {
    expect(isRecordingValid(entry(), UNITS)).toBe(true)
  })

  /**
   * 最典型的失效：断句规则升版，句子被重新切过，第 1 句现在是别的内容。
   * 编号还在、时长还在，只有文本能告诉我们对不上了。
   */
  it('这个编号现在是另一句话 → 失效', () => {
    const resegmented = [...UNITS]
    resegmented[1] = unit(1, 'You can watch this video here. But one of the most', 5000)
    expect(isRecordingValid(entry(), resegmented)).toBe(false)
  })

  it('文本一样但起点挪了（前面多切出一句）→ 失效', () => {
    const shifted = [...UNITS]
    shifted[1] = unit(1, 'You can watch this video here.', 5400)
    expect(isRecordingValid(entry(), shifted)).toBe(false)
  })

  it('句子总数变少、这个编号已经不存在 → 失效', () => {
    expect(isRecordingValid(entry({ unitIndex: 9 }), UNITS)).toBe(false)
    expect(isRecordingValid(entry(), [])).toBe(false)
  })

  /**
   * ⚠️ **指纹不是判据**。`shadowSignature` 是 `规则版本:pauseMs`，
   * **不含标点状态**：点一次「重新补标点」，文本全变而指纹纹丝不动。
   * 拿指纹当"有效"的证据，会让错位的录音被放行——正是这个函数要防的事。
   */
  it('指纹一样但文本变了（重新补过标点）→ 仍然失效', () => {
    const repunctuated = [...UNITS]
    repunctuated[1] = unit(1, 'you can watch this video here', 5000)
    expect(isRecordingValid(entry({ segSig: 'v6:500' }), repunctuated)).toBe(false)
  })

  /**
   * 反过来：规则升版了，但**这一句恰好没被重切**。
   * 不该因为版本号变了就把一条好录音作废。
   */
  it('指纹不一样但这一句没变 → 仍然有效', () => {
    expect(isRecordingValid(entry({ segSig: 'v5:500' }), UNITS)).toBe(true)
    expect(isRecordingValid(entry({ segSig: null }), UNITS)).toBe(true)
  })

  it('只有句末变了（后面那句被并进来又切开）→ 文本一致就仍然有效', () => {
    // endMs 不参与判定：文本和起点一致就是同一句，句末只是切分的副产品
    expect(isRecordingValid(entry({ endMs: 123456 }), UNITS)).toBe(true)
  })
})

describe('hasValidRecording', () => {
  const entries = new Map<number, RecordingEntry>([
    [1, entry()],
    [2, entry({ unitIndex: 2, text: '这句已经不是原来那句了', startMs: 7100 })],
  ])

  it('有且有效 → true；有但失效 → false；根本没录过 → false', () => {
    expect(hasValidRecording(entries, 1, UNITS)).toBe(true)
    expect(hasValidRecording(entries, 2, UNITS)).toBe(false)
    expect(hasValidRecording(entries, 0, UNITS)).toBe(false)
    expect(hasValidRecording(entries, -1, UNITS)).toBe(false)
  })

  it('字幕还没加载（units 为空）时一律 false，不显示任何回听入口', () => {
    expect(hasValidRecording(entries, 1, [])).toBe(false)
  })
})
