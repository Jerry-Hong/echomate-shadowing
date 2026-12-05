import { describe, expect, it } from 'vitest'
import { BACKCHANNEL_MAX_WORDS, shouldPauseForUnit } from '@shared/shadow'
import type { ShadowUnit } from '@shared/types'

/**
 * 「播到这一句末尾要不要停下来等跟读」（v2-M1 §3.5）。
 *
 * **手动跟读和自动跟读共用这一个判断。** 两边各写一套的话，迟早变成
 * "手动会停、自动不停"，而那种不一致用户只会觉得"这应用时灵时不灵"。
 */

const unit = (text: string, over: Partial<ShadowUnit> = {}): ShadowUnit => ({
  index: 0,
  text,
  startMs: 0,
  endMs: 1000,
  ...over,
})

describe('shouldPauseForUnit', () => {
  it('普通句子照常停', () => {
    expect(shouldPauseForUnit(unit('I went to the store.'))).toBe(true)
  })

  /**
   * ⚠️ **v1 行为变化**：BACKLOG 第 17 条的"非语音不停"在 v1 里
   * **只在自动跟读那条路上实现了**，手动跟读其实还会停在 `[Music]` 上。
   * M1 起两条路共用这个判断，手动也一并跳过。
   */
  it.each(['[Music]', '[Applause]', '♪ ♪', '>>'])('非语音单元（%s）不停', (text) => {
    expect(shouldPauseForUnit(unit(text))).toBe(false)
  })

  it('换人开头且 ≤2 词的附和不停', () => {
    expect(shouldPauseForUnit(unit('Yeah.', { speakerChange: true }))).toBe(false)
    expect(shouldPauseForUnit(unit('All right.', { speakerChange: true }))).toBe(false)
  })

  it('换人开头但超过 2 词的，照常停', () => {
    expect(shouldPauseForUnit(unit('You want a banana?', { speakerChange: true }))).toBe(true)
  })

  /**
   * **对照组，整条规则的分界线在这里。**
   * "Wow." "Let's go." 是同一个人说的完整短句，值得跟读；
   * 被人打断时的"嗯""好的"不是一回事。实测 `NQSjGEYAbJE`：
   * 658 个单元里 ≤2 词的有 82 个，只有 37 个是换人开头的。
   */
  it.each(['Wow.', 'Yummy.', "Let's go.", 'Okay.'])(
    '同一说话人的 ≤2 词短句（%s）照常停',
    (text) => {
      expect(shouldPauseForUnit(unit(text))).toBe(true)
    },
  )

  it('边界：正好 2 词不停，3 词停', () => {
    expect(BACKCHANNEL_MAX_WORDS).toBe(2)
    expect(shouldPauseForUnit(unit('All right.', { speakerChange: true }))).toBe(false)
    expect(shouldPauseForUnit(unit('Yeah I know.', { speakerChange: true }))).toBe(true)
  })

  /**
   * 用户主动点了这一句，就是想练它——哪怕它只有两个词。
   * **自动推进和主动选择是两回事。**
   */
  it('用户主动选中时一律停，覆盖上面所有规则', () => {
    expect(shouldPauseForUnit(unit('Yeah.', { speakerChange: true }), true)).toBe(true)
    expect(shouldPauseForUnit(unit('[Music]'), true)).toBe(true)
  })

  it('没有单元时不停（越界、已读到末尾）', () => {
    expect(shouldPauseForUnit(undefined)).toBe(false)
    expect(shouldPauseForUnit(undefined, true)).toBe(false)
  })
})
