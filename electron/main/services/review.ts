import type { LookupCard, LookupKind, ReviewState, ReviewSummary, VocabItem } from '@shared/types'
import type { Db } from './db'
import { initialReviewState } from './srs'

/**
 * review_state 表的读写 + 复习队列查询。纯 SQL 层，用临时库就能测。
 *
 * 贯穿全文件的一条：**没有状态行的词条要当作"立即到期"，不能当作不存在。**
 * 收藏是 M6 就有的功能，而 review_state 是那之后才开始写的——
 * 用 INNER JOIN 的话，老词条会从复习队列里永远消失，而生词本里明明看得到。
 */

interface StateRow {
  easiness: number
  interval_days: number
  repetitions: number
  lapses: number
  due_at: number
  last_reviewed_at: number | null
}

function toState(row: StateRow): ReviewState {
  return {
    easiness: row.easiness,
    intervalDays: row.interval_days,
    repetitions: row.repetitions,
    lapses: row.lapses,
    dueAt: row.due_at,
    lastReviewedAt: row.last_reviewed_at,
  }
}

export function findReviewState(db: Db, vocabId: number): ReviewState | null {
  const row = db
    .prepare(
      `SELECT easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at
       FROM review_state WHERE vocab_id = ?`,
    )
    .get(vocabId) as StateRow | undefined

  return row ? toState(row) : null
}

/**
 * 写回复习状态。
 *
 * ⚠️ 必须是 upsert 而不是 UPDATE：老词条没有状态行，UPDATE 会**静默命中 0 行**——
 * 用户评了分，界面上什么都没变，一点报错都没有。
 */
export function saveReviewState(db: Db, vocabId: number, state: ReviewState): void {
  db.prepare(
    `INSERT INTO review_state
       (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at)
     VALUES (@vocabId, @easiness, @intervalDays, @repetitions, @lapses, @dueAt, @lastReviewedAt)
     ON CONFLICT(vocab_id) DO UPDATE SET
       easiness = excluded.easiness,
       interval_days = excluded.interval_days,
       repetitions = excluded.repetitions,
       lapses = excluded.lapses,
       due_at = excluded.due_at,
       last_reviewed_at = excluded.last_reviewed_at`,
  ).run({ vocabId, ...state })
}

interface ItemRow extends Partial<StateRow> {
  id: number
  term: string
  kind: string
  card_json: string
  search_text: string | null
  created_at: number
}

/**
 * 没有状态行时用什么顶上：一个"立即到期"的初始状态。
 * 基准时间用词条的收藏时间，这样老词条之间还能按收藏先后排出个次序来。
 */
function stateOf(row: ItemRow): ReviewState {
  if (row.due_at === null || row.due_at === undefined) return initialReviewState(row.created_at)
  return toState(row as StateRow)
}

function toItem(row: ItemRow): VocabItem {
  return {
    entry: {
      id: row.id,
      term: row.term,
      kind: row.kind as LookupKind,
      card: JSON.parse(row.card_json) as LookupCard,
      /*
        ⚠️ 搜索用的那一团文本要**一路带到渲染进程**（v2.1-M3-5）。
        生词本页面的搜索框走的是这条通道（`reviewOverview`），不是 `vocab:list`——
        漏在这儿的表现是"按中文搜不到"，而单测里 `listVocab` 那条是绿的。
      */
      searchText: row.search_text,
      createdAt: row.created_at,
    },
    state: stateOf(row),
  }
}

const SELECT_ITEM = `
  SELECT v.id, v.term, v.kind, v.card_json, v.search_text, v.created_at,
         r.easiness, r.interval_days, r.repetitions, r.lapses, r.due_at, r.last_reviewed_at
  FROM vocab_items v
  LEFT JOIN review_state r ON r.vocab_id = v.id`

/** 生词本全量（带复习状态），按收藏时间倒序 */
export function listVocabItems(db: Db, limit = 500): VocabItem[] {
  const rows = db
    .prepare(`${SELECT_ITEM} ORDER BY v.created_at DESC, v.id DESC LIMIT ?`)
    .all(limit) as ItemRow[]
  return rows.map(toItem)
}

/**
 * 今天（含逾期）该复习的。
 *
 * 排序按到期时间升序——**欠得最久的先还**。按收藏时间排的话，
 * 逾期两周的老词条会一直排在昨天刚收藏的后面，永远轮不到。
 */
export function listDue(db: Db, now: number, limit = 0): VocabItem[] {
  const rows = db
    .prepare(
      `${SELECT_ITEM}
       WHERE COALESCE(r.due_at, v.created_at) <= ?
       ORDER BY COALESCE(r.due_at, v.created_at) ASC, v.id ASC
       ${limit > 0 ? 'LIMIT ' + Math.floor(limit) : ''}`,
    )
    .all(now) as ItemRow[]
  return rows.map(toItem)
}

export function reviewSummary(db: Db, now: number): ReviewSummary {
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN COALESCE(r.due_at, v.created_at) <= ? THEN 1 ELSE 0 END) AS due,
         SUM(CASE WHEN COALESCE(r.repetitions, 0) = 0 THEN 1 ELSE 0 END) AS fresh
       FROM vocab_items v
       LEFT JOIN review_state r ON r.vocab_id = v.id`,
    )
    .get(now) as { total: number; due: number | null; fresh: number | null }

  // 空表时 SUM 返回 NULL，直接透出去界面会显示 "null 条"
  return { due: row.due ?? 0, total: row.total, fresh: row.fresh ?? 0 }
}
