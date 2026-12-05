import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LookupCard } from '@shared/types'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  findReviewState,
  listDue,
  listVocabItems,
  reviewSummary,
  saveReviewState,
} from '../../electron/main/services/review'
import { DAY_MS, initialReviewState } from '../../electron/main/services/srs'
import { saveVocab } from '../../electron/main/services/vocab'

const NOW = 1_700_000_000_000

function card(term: string, over: Partial<LookupCard> = {}): LookupCard {
  return {
    term,
    kind: 'word',
    context: `A sentence with ${term} in it.`,
    videoId: null,
    pronunciation: { ipa: null, audioUrl: null, source: null },
    senses: [{ zh: `${term} 的释义`, example: `An example of ${term}.`, exampleZh: '例句中译' }],
    expressions: [],
    sentence: null,
    ai: { provider: 'openai-compatible', model: 'fake' },
    createdAt: NOW,
    ...over,
    // Partial 里的 explain 可能是 undefined，而约定是"null = 没有讲解"
    explain: over.explain ?? null,
  }
}

describe('review_state 读写', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-review-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('收藏时建的初始状态能读回来', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)
    const state = findReviewState(db, entry.id)

    expect(state).toEqual(initialReviewState(NOW))
  })

  it('没有这条记录时返回 null，而不是造一个假状态', () => {
    expect(findReviewState(db, 999)).toBeNull()
  })

  it('写回去的状态每个字段都存得住', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)
    const next = {
      easiness: 2.36,
      intervalDays: 6,
      repetitions: 2,
      lapses: 1,
      dueAt: NOW + 6 * DAY_MS,
      lastReviewedAt: NOW,
    }

    saveReviewState(db, entry.id, next)
    expect(findReviewState(db, entry.id)).toEqual(next)
  })

  /**
   * 旧版本收藏的词条可能没有 review_state 行（那时还没建）。
   * 直接 UPDATE 会静默命中 0 行——用户评了分，界面上什么都没变，
   * 而且一点报错都没有。必须是 upsert。
   */
  it('没有状态行时写入会补建，不是静默丢弃', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)
    db.prepare('DELETE FROM review_state WHERE vocab_id = ?').run(entry.id)
    expect(findReviewState(db, entry.id)).toBeNull()

    const s = initialReviewState(NOW)
    saveReviewState(db, entry.id, s)
    expect(findReviewState(db, entry.id)).toEqual(s)
  })
})

describe('listDue', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-review-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 收藏一条并把它的到期时间挪到指定时刻 */
  function seed(term: string, dueAt: number) {
    const entry = saveVocab(db, card(term), NOW)
    saveReviewState(db, entry.id, { ...initialReviewState(NOW), dueAt })
    return entry
  }

  it('只给已经到期的，还没到的不打扰', () => {
    seed('due-now', NOW)
    seed('overdue', NOW - 3 * DAY_MS)
    seed('later', NOW + 5 * DAY_MS)

    const due = listDue(db, NOW)
    expect(due.map((d) => d.entry.term).sort()).toEqual(['due-now', 'overdue'])
  })

  it('逾期最久的排最前面——欠得最久的先还', () => {
    seed('a', NOW - DAY_MS)
    seed('b', NOW - 5 * DAY_MS)
    seed('c', NOW)

    expect(listDue(db, NOW).map((d) => d.entry.term)).toEqual(['b', 'a', 'c'])
  })

  it('每条都带着自己的复习状态，界面不用再查一次', () => {
    const entry = seed('serendipity', NOW)
    const [item] = listDue(db, NOW)

    expect(item.entry.id).toBe(entry.id)
    expect(item.entry.card.senses[0].zh).toBe('serendipity 的释义')
    expect(item.state.dueAt).toBe(NOW)
  })

  it('limit 截断队列，但顺序仍然是最该复习的在前', () => {
    seed('a', NOW - DAY_MS)
    seed('b', NOW - 5 * DAY_MS)
    seed('c', NOW - 3 * DAY_MS)

    expect(listDue(db, NOW, 2).map((d) => d.entry.term)).toEqual(['b', 'c'])
  })

  /**
   * 旧版本收藏的词条没有 review_state 行。
   * 用 INNER JOIN 的话它们会从复习队列里**永远消失**，而生词本里明明看得到。
   */
  it('没有状态行的老词条也要出现在队列里，当作立即到期', () => {
    const entry = saveVocab(db, card('legacy'), NOW)
    db.prepare('DELETE FROM review_state WHERE vocab_id = ?').run(entry.id)

    const due = listDue(db, NOW)
    expect(due.map((d) => d.entry.term)).toContain('legacy')
    expect(due.find((d) => d.entry.term === 'legacy')?.state.repetitions).toBe(0)
  })
})

describe('listVocabItems / reviewSummary', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-review-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('生词本列表按收藏时间倒序，每条带复习状态', () => {
    saveVocab(db, card('first'), NOW)
    saveVocab(db, card('second'), NOW + 1000)

    const items = listVocabItems(db)
    expect(items.map((i) => i.entry.term)).toEqual(['second', 'first'])
    expect(items[0].state.dueAt).toBe(NOW + 1000)
  })

  it('汇总数字：到期数 / 总数 / 还没复习过的', () => {
    const a = saveVocab(db, card('a'), NOW)
    saveVocab(db, card('b'), NOW)
    // a 已经复习过一轮，排到 6 天后
    saveReviewState(db, a.id, {
      ...initialReviewState(NOW),
      repetitions: 2,
      dueAt: NOW + 6 * DAY_MS,
      lastReviewedAt: NOW,
    })

    expect(reviewSummary(db, NOW)).toEqual({ due: 1, total: 2, fresh: 1 })
  })

  it('空库不报错，各项都是 0', () => {
    expect(reviewSummary(db, NOW)).toEqual({ due: 0, total: 0, fresh: 0 })
  })
})
