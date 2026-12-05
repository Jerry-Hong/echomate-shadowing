import { describe, expect, it } from 'vitest'
import { IDLE_AUTO_SHADOW, isListening, type AutoShadowState } from '@shared/shadow-vad'
import { recordBadgeLabel } from '../../src/components/PlayerControls'

/**
 * 跟读卡片右上角那个录音标记写什么（v2-M4 §6.1 / v2-M5 §7.1）。
 *
 * 这一条补的是**链条的最后一环**。整条链是：
 *
 *   状态机的 phase  →  isListening()  →  接线层开 / 关麦  →  micOpen  →  这行字
 *   └── 已有单测 ──────────┘                                        └── 在这之前没人验 ──┘
 *
 * `isListening(standby) === false` 在 shadow-vad.test.ts 里压着两条，
 * 但"麦关着的时候这行字写什么"一直没有任何东西验——而那正是用户唯一
 * 看得见的东西。写错了的后果是：这一句明明已经读完、麦早关了，
 * 标记却还写着「正在录」，用户以为还在录，实际一个字节都没在写。
 */
describe('录音标记的文字', () => {
  const standby: AutoShadowState = { ...IDLE_AUTO_SHADOW, phase: 'standby' }
  const timedOut: AutoShadowState = { ...IDLE_AUTO_SHADOW, phase: 'timed_out' }

  it('麦真的开着时才说「正在录」', () => {
    expect(recordBadgeLabel('ready', true)).toBe('🔴 正在录')
  })

  it('麦关着时说「录音开着」，不说「正在录」', () => {
    expect(recordBadgeLabel('ready', false)).toBe('录音开着')
    expect(recordBadgeLabel('ready', false)).not.toContain('正在录')
  })

  /**
   * ⚠️ 本条的重点：**standby 下不许出现「正在录」**。
   *
   * standby = 这一句读完了、停在这儿等你决定（§6.3）。那时麦是关的
   * （isListening 为 false），所以标记必须退回「录音开着」。
   * 这里把状态机的判定和这行字接起来验，而不是各验一半。
   */
  it.each([
    ['standby（读完停在这儿）', standby],
    ['timed_out（等超时了）', timedOut],
  ])('%s：麦是关的，所以标记不说「正在录」', (_name, state) => {
    expect(isListening(state), '这个 phase 下状态机认为该开麦，前提就不成立').toBe(false)
    expect(recordBadgeLabel('ready', isListening(state))).toBe('录音开着')
  })

  it('麦克风还在启动时如实说「准备中」，不抢先说「正在录」', () => {
    expect(recordBadgeLabel('starting', false)).toBe('⏳ 麦克风准备中…')
    // 即使引擎已经报了 micOpen，starting 期间也先说准备中
    expect(recordBadgeLabel('starting', true)).not.toContain('正在录')
  })
})
