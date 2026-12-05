import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STUDY_GOAL_MS,
  STUDY_GOAL_MAX_MS,
  STUDY_GOAL_OPTIONS_MIN,
  sanitizeStudyGoalMs,
} from '@shared/study-config'

/** 今日目标的清洗（v2-M3 §5.4）。库里是明文 SQLite，值可能是旧版本写的、手改的 */

describe('sanitizeStudyGoalMs', () => {
  it('没存过 / 空值 = 不设目标', () => {
    expect(sanitizeStudyGoalMs(null)).toBe(DEFAULT_STUDY_GOAL_MS)
    expect(sanitizeStudyGoalMs(undefined)).toBe(DEFAULT_STUDY_GOAL_MS)
    expect(sanitizeStudyGoalMs('')).toBe(DEFAULT_STUDY_GOAL_MS)
    expect(DEFAULT_STUDY_GOAL_MS).toBe(0)
  })

  it('库里存的是字符串，读出来要是数', () => {
    expect(sanitizeStudyGoalMs('1800000')).toBe(30 * 60_000)
  })

  it('脏值一律回落到不设目标，而不是一个莫名其妙的目标', () => {
    for (const bad of ['abc', Number.NaN, Number.POSITIVE_INFINITY, -1, -60_000, 0, {}, []]) {
      expect(sanitizeStudyGoalMs(bad)).toBe(DEFAULT_STUDY_GOAL_MS)
    }
  })

  it('上限是一天：再大的值钳到一天', () => {
    expect(sanitizeStudyGoalMs(STUDY_GOAL_MAX_MS)).toBe(STUDY_GOAL_MAX_MS)
    expect(sanitizeStudyGoalMs(STUDY_GOAL_MAX_MS + 1)).toBe(STUDY_GOAL_MAX_MS)
    expect(sanitizeStudyGoalMs(999 * 60 * 60 * 1000)).toBe(STUDY_GOAL_MAX_MS)
  })

  it('小数向下取整', () => {
    expect(sanitizeStudyGoalMs(1999.9)).toBe(1999)
  })

  /**
   * **刻意不吸附到那几档。** 通道收毫秒、界面只给档位，两件事分开：
   * E2E 要能设一个两秒的目标来验到点提醒（§5.5），吸附的话那条用例
   * 就得真等 20 分钟。
   */
  it('不在档位里的值照原样留着（界面只给档位，通道收毫秒）', () => {
    expect(sanitizeStudyGoalMs(2_000)).toBe(2_000)
    expect(sanitizeStudyGoalMs(7 * 60_000)).toBe(7 * 60_000)
  })

  it('弹层的档位都能原样存下来', () => {
    for (const min of STUDY_GOAL_OPTIONS_MIN) {
      expect(sanitizeStudyGoalMs(min * 60_000)).toBe(min * 60_000)
    }
  })
})
