import type { ReviewState } from '@shared/types'

/** SM-2 间隔重复排程（TDD §7.5）。纯函数，时间由调用方注入以便测试。 */

export const DAY_MS = 24 * 60 * 60 * 1000

export function initialReviewState(now: number): ReviewState {
  return {
    easiness: 2.5,
    intervalDays: 0,
    repetitions: 0,
    lapses: 0,
    dueAt: now,
    lastReviewedAt: null,
  }
}

/**
 * @param grade 0-5，SM-2 原始评分；< 3 视为遗忘
 */
export function grade(
  state: ReviewState,
  grade: number,
  now: number,
): ReviewState {
  if (!Number.isInteger(grade) || grade < 0 || grade > 5) {
    throw new RangeError(`grade 必须是 0-5 的整数，收到 ${grade}`)
  }

  const easiness = Math.max(
    1.3,
    state.easiness + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)),
  )

  if (grade < 3) {
    return {
      easiness,
      intervalDays: 1,
      repetitions: 0,
      lapses: state.lapses + 1,
      dueAt: now + DAY_MS,
      lastReviewedAt: now,
    }
  }

  const repetitions = state.repetitions + 1
  const intervalDays =
    repetitions === 1
      ? 1
      : repetitions === 2
        ? 6
        : Math.round(state.intervalDays * easiness)

  return {
    easiness,
    intervalDays,
    repetitions,
    lapses: state.lapses,
    dueAt: now + intervalDays * DAY_MS,
    lastReviewedAt: now,
  }
}
