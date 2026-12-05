import type { VocabCleanupMode } from './types'

/**
 * 生词本 1,000 条清理提示（v2.1-M5 §8.2）。两个进程共用的阈值和判断。
 *
 * ⚠️⚠️ 下面四个数**都是产品判断，不是实测值**（PRD / TDD §8.2，2026-11-28 定"这一轮不改"）。
 * 没有任何数据证明 1,000 条就"太多"、300 条就"刚好"——用下来不合适就直接改，
 * 改的时候 tests/unit/vocab-cleanup.test.ts 里的边界用例会跟着红，那是提醒你同步改断言。
 */

/** 条数 ≥ 这个数时，下一次查词的弹窗里提示清理 */
export const CLEANUP_PROMPT_AT = 1000

/** 「只保留最近 300 条」：按收藏时间（created_at 倒序，同时间 id 倒序）留这么多条 */
export const CLEANUP_KEEP_RECENT = 300

/**
 * 「清除已掌握的」：`review_state.interval_days` **严格大于**这个天数才算掌握。
 * 用 SM-2 的原始间隔，不受复习节奏系数影响（节奏系数只乘在 due_at 上，见 shared/review.ts 的 PACE_FACTOR）。
 * 没有复习状态行的卡算**没掌握**。
 */
export const MASTERED_INTERVAL_DAYS = 60

/** 「稍后再说」之后，再多这么多条才再提醒 */
export const CLEANUP_SNOOZE_STEP = 100

const MODES: readonly VocabCleanupMode[] = ['keep-recent', 'mastered', 'all', 'later']

/** IPC 进来的 mode 是渲染进程给的任意值，先过这一道再碰库 */
export function isCleanupMode(x: unknown): x is VocabCleanupMode {
  return typeof x === 'string' && (MODES as readonly string[]).includes(x)
}

/**
 * 要不要在查词弹窗里提示清理。
 *
 * @param total 生词本现在的条数
 * @param noticeAt 「稍后再说」时记下的条数（settings `vocab.cleanupNoticeAt`）；没记过是 null
 *
 * | 情况 | 结果 |
 * |---|---|
 * | `total < 1000` | 不提醒 |
 * | 没记过，或记的值 < 1000（不可能是一次有效的"稍后"，当没记过） | 提醒 |
 * | 记过 | `total ≥ noticeAt + 100` 才提醒 |
 *
 * ⚠️ 「条数掉回 1,000 以下时记录作废」**不在这里**：这个函数只看得到当下，
 * 看不出中间掉下去过（1000 时点稍后 → 删到 500 → 攒回 1000，这里看到的是 `(1000, 1000)`）。
 * 作废是在**删除路径**上做的（services/vocab.ts 的 `dropStaleCleanupNotice`）。
 */
export function shouldPromptCleanup(total: number, noticeAt: number | null): boolean {
  if (total < CLEANUP_PROMPT_AT) return false
  if (noticeAt === null || noticeAt < CLEANUP_PROMPT_AT) return true
  return total >= noticeAt + CLEANUP_SNOOZE_STEP
}
