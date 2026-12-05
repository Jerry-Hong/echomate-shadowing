import { GRADE_SCORE, PACE_FACTOR } from '@shared/review'
import type {
  ReviewConfig,
  ReviewGrade,
  ReviewGradeResponse,
  ReviewSummary,
  VocabItem,
} from '@shared/types'
import type { Db } from './db'
import { findReviewState, listDue, listVocabItems, reviewSummary, saveReviewState } from './review'
import { readReviewConfig } from './settings'
import { DAY_MS, grade as sm2, initialReviewState } from './srs'

/**
 * 复习的业务逻辑（TDD §7.5）。
 * 和其它 service 一样刻意不 import electron，整层可以单测。
 *
 * SM-2 本身在 srs.ts，是纯的、不知道数据库也不知道用户偏好。
 * 这一层负责把它接到库和设置上：三档评分 → 0~5、节奏系数 → 下次到期时间。
 */

export interface ReviewOverview {
  /** 生词本全量（带复习状态） */
  items: VocabItem[]
  /** 今天该复习的（已按每日上限截断） */
  due: VocabItem[]
  summary: ReviewSummary
  config: ReviewConfig
}

/** 两个页面要的东西一次给全：一个页面一次 IPC，不用来回凑 */
export function overview(db: Db, now: number): ReviewOverview {
  return {
    items: listVocabItems(db),
    due: dueQueue(db, now),
    summary: reviewSummary(db, now),
    config: readReviewConfig(db),
  }
}

/** 今天的复习队列，受设置里的每日上限约束 */
export function dueQueue(db: Db, now: number): VocabItem[] {
  return listDue(db, now, readReviewConfig(db).dailyLimit)
}

/**
 * 给一个词条评分并推进排程。
 *
 * @param g 界面上的三档。转成 SM-2 的 0~5 走 shared/review.ts 那份映射——
 *   主进程和渲染进程必须用同一份，否则界面说"模糊"、算法按"忘了"处理。
 */
export function gradeEntry(
  db: Db,
  vocabId: number,
  g: ReviewGrade,
  now: number,
): ReviewGradeResponse {
  const exists = db.prepare('SELECT created_at FROM vocab_items WHERE id = ?').get(vocabId) as
    | { created_at: number }
    | undefined

  if (!exists) {
    return { ok: false, error: { code: 'UNKNOWN', message: '这条生词已经不在生词本里了。' } }
  }

  // 老词条（M6 收藏、那时还不写 review_state）没有状态行，当场补一个初始状态。
  // 不补的话它们永远评不了分，而生词本里明明看得到。
  const current = findReviewState(db, vocabId) ?? initialReviewState(exists.created_at)

  const next = sm2(current, GRADE_SCORE[g], now)
  const state = { ...next, dueAt: pacedDueAt(next.dueAt, next.intervalDays, g, db, now) }

  saveReviewState(db, vocabId, state)
  return { ok: true, state }
}

/**
 * 按用户选的节奏缩放下次到期时间。
 *
 * ⚠️ 只动 dueAt，**绝不写回 intervalDays**：写回去的话缩放会在每一轮上
 * 复利叠加，改回「按记忆曲线」也回不来了。记忆曲线始终是那条曲线，
 * 用户选的只是比它更紧还是更松。
 *
 * 答错不缩放——「忘了」就是明天重来，不该因为选了「轻松」就拖到后天。
 */
function pacedDueAt(
  dueAt: number,
  intervalDays: number,
  g: ReviewGrade,
  db: Db,
  now: number,
): number {
  if (g === 'forgot') return dueAt

  const factor = PACE_FACTOR[readReviewConfig(db).pace]
  if (factor === 1) return dueAt

  // 至少隔几个小时，别缩到"刚评完又立刻到期"
  const scaled = Math.max(Math.round(intervalDays * factor * DAY_MS), 4 * 60 * 60 * 1000)
  return now + scaled
}
