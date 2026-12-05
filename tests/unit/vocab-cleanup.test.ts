import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { VocabCleanupMode } from '@shared/types'
import { isCleanupMode, shouldPromptCleanup } from '@shared/vocab-cleanup'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  readCleanupNoticeAt,
  writeCleanupNoticeAt,
} from '../../electron/main/services/settings'
import {
  cleanupVocab,
  countVocab,
  removeVocab,
  vocabCountView,
} from '../../electron/main/services/vocab'

/**
 * 生词本 1,000 条清理（v2.1-M5-3，TDD §8.2）。
 *
 * 纯函数 `shouldPromptCleanup` 的边界 + 主进程 services 的计数 / 三种清理 / 「稍后」记录。
 * IPC 通道契约在 vocab-ipc.test.ts；preload 和 index.ts 的接线归 e2e（vocab-cleanup.spec.ts）。
 *
 * 种卡片直接写 SQL，不走 saveVocab：saveVocab 每次都要全表扫一遍找重复词条，
 * 一条用例种一千多条会白白慢上几秒，而这里要验的和卡片内容无关。
 */

const NOW = 1_700_000_000_000
const NOTICE_KEY = 'vocab.cleanupNoticeAt'

let dir: string
let db: Db

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-cleanup-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

interface SeedOpts {
  /** 每张卡的复习间隔；返回 null = 不建 review_state 行 */
  interval?: (i: number) => number | null
  /** 每张卡的收藏时间 */
  createdAt?: (i: number) => number
}

let seq = 0

/** 追加 n 张卡（词条全局不重复），返回新卡的 id（按插入顺序） */
function seed(target: Db, n: number, opts: SeedOpts = {}): number[] {
  const insVocab = target.prepare(
    "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES (?, 'word', '{}', ?)",
  )
  const insState = target.prepare(
    'INSERT INTO review_state (vocab_id, interval_days, due_at) VALUES (?, ?, ?)',
  )
  const ids: number[] = []
  target.transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = Number(
        insVocab.run(`w${seq++}`, opts.createdAt ? opts.createdAt(i) : NOW + seq).lastInsertRowid,
      )
      const interval = opts.interval ? opts.interval(i) : 1
      if (interval !== null) insState.run(id, interval, NOW)
      ids.push(id)
    }
  })()
  return ids
}

function reviewCount(target: Db): number {
  return (target.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n
}

function noticeRow(target: Db): string | null {
  const row = target.prepare('SELECT value FROM settings WHERE key = ?').get(NOTICE_KEY) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

// ---------------------------------------------------------------------------

describe('shouldPromptCleanup（纯函数）', () => {
  it('999 条不提醒，1000 条提醒', () => {
    expect(shouldPromptCleanup(999, null)).toBe(false)
    expect(shouldPromptCleanup(1000, null)).toBe(true)
  })

  it('稍后再说记在 1000：1099 不提醒、1100 提醒', () => {
    expect(shouldPromptCleanup(1000, 1000)).toBe(false)
    expect(shouldPromptCleanup(1099, 1000)).toBe(false)
    expect(shouldPromptCleanup(1100, 1000)).toBe(true)
  })

  it('有记录也不能让 1000 以下提醒', () => {
    expect(shouldPromptCleanup(999, 500)).toBe(false)
    expect(shouldPromptCleanup(0, null)).toBe(false)
  })

  it('记录 < 1000（不可能是一次有效的"稍后"）当没记过', () => {
    expect(shouldPromptCleanup(1000, 999)).toBe(true)
  })

  it('isCleanupMode 只认四个值', () => {
    for (const m of ['keep-recent', 'mastered', 'all', 'later']) expect(isCleanupMode(m)).toBe(true)
    for (const m of ['', 'ALL', 'keep_recent', 'delete', null, undefined, 1, {}])
      expect(isCleanupMode(m)).toBe(false)
  })
})

describe('vocab.cleanupNoticeAt 的读写', () => {
  it('没记过是 null，写什么读什么', () => {
    expect(readCleanupNoticeAt(db)).toBeNull()
    writeCleanupNoticeAt(db, 1234)
    expect(readCleanupNoticeAt(db)).toBe(1234)
    expect(noticeRow(db)).toBe('1234')
  })

  it.each(['', '  ', 'abc', '-5', '10.5', 'NaN'])('脏值 %j 读成 null', (raw) => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(NOTICE_KEY, raw)
    expect(readCleanupNoticeAt(db)).toBeNull()
  })
})

describe('vocabCountView：计数 + 要不要提示（经过库）', () => {
  it('999 条不提醒，第 1000 条提醒', () => {
    seed(db, 999)
    expect(vocabCountView(db)).toMatchObject({ total: 999, shouldPrompt: false })
    seed(db, 1)
    expect(vocabCountView(db)).toMatchObject({ total: 1000, shouldPrompt: true })
  })
})

describe('稍后再说', () => {
  it('一行不删、只记条数；之后 1099 不提醒、1100 提醒', () => {
    seed(db, 1000)
    const before = reviewCount(db)

    expect(cleanupVocab(db, 'later')).toEqual({ removed: 0, total: 1000 })
    expect(countVocab(db)).toBe(1000)
    expect(reviewCount(db)).toBe(before)
    expect(readCleanupNoticeAt(db)).toBe(1000)

    expect(vocabCountView(db).shouldPrompt).toBe(false)
    seed(db, 99)
    expect(vocabCountView(db)).toMatchObject({ total: 1099, shouldPrompt: false })
    seed(db, 1)
    expect(vocabCountView(db)).toMatchObject({ total: 1100, shouldPrompt: true })
  })

  it('手动删到 1000 以下，记录作废：攒回 1000 时就提醒（不用等到 1100）', () => {
    const ids = seed(db, 1000)
    cleanupVocab(db, 'later')

    removeVocab(db, ids[0])
    expect(countVocab(db)).toBe(999)
    expect(noticeRow(db)).toBeNull()

    seed(db, 1)
    expect(vocabCountView(db)).toMatchObject({ total: 1000, shouldPrompt: true })
  })

  it('清除已掌握的清到 1000 以下，记录同样作废', () => {
    seed(db, 995)
    seed(db, 5, { interval: () => 90 })
    cleanupVocab(db, 'later')
    expect(readCleanupNoticeAt(db)).toBe(1000)

    expect(cleanupVocab(db, 'mastered')).toEqual({ removed: 5, total: 995 })
    expect(noticeRow(db)).toBeNull()

    seed(db, 5)
    expect(vocabCountView(db)).toMatchObject({ total: 1000, shouldPrompt: true })
  })

  it('删了但没掉到 1000 以下，记录保留', () => {
    const ids = seed(db, 1100)
    cleanupVocab(db, 'later')
    removeVocab(db, ids[0])
    expect(countVocab(db)).toBe(1099)
    expect(readCleanupNoticeAt(db)).toBe(1100)
  })
})

describe('清除已掌握的（interval_days > 60）', () => {
  it('间隔正好 60 天保留、61 天删除', () => {
    const [d60] = seed(db, 1, { interval: () => 60 })
    const [d61] = seed(db, 1, { interval: () => 61 })

    expect(cleanupVocab(db, 'mastered')).toEqual({ removed: 1, total: 1 })
    const left = db.prepare('SELECT id FROM vocab_items').all() as Array<{ id: number }>
    expect(left.map((r) => r.id)).toEqual([d60])
    expect(left.map((r) => r.id)).not.toContain(d61)
  })

  it('没有复习状态的卡算没掌握，留下', () => {
    const [noState] = seed(db, 1, { interval: () => null })
    seed(db, 2, { interval: () => 365 })

    expect(cleanupVocab(db, 'mastered')).toEqual({ removed: 2, total: 1 })
    const left = db.prepare('SELECT id FROM vocab_items').all() as Array<{ id: number }>
    expect(left.map((r) => r.id)).toEqual([noState])
  })

  it('清完还剩 ≥ 1000：按「稍后」记下剩余条数（1050 清 20 → 1030；1129 不提醒、1130 提醒）', () => {
    seed(db, 1030)
    seed(db, 20, { interval: () => 61 })
    expect(vocabCountView(db).shouldPrompt).toBe(true)

    expect(cleanupVocab(db, 'mastered')).toEqual({ removed: 20, total: 1030 })
    expect(readCleanupNoticeAt(db)).toBe(1030)
    expect(vocabCountView(db).shouldPrompt).toBe(false)

    seed(db, 99)
    expect(vocabCountView(db)).toMatchObject({ total: 1129, shouldPrompt: false })
    seed(db, 1)
    expect(vocabCountView(db)).toMatchObject({ total: 1130, shouldPrompt: true })
  })
})

describe('只保留最近 300 条', () => {
  it('留下的是收藏时间最新的 300 条（同时间按 id 倒序）', () => {
    /*
      插入顺序和收藏时间刻意打乱（按 i 取一个"伪随机"的时间），
      并且让一批卡片收藏时间相同、正好卡在第 300 名附近——
      这样"按 id 排""按插入顺序排""按时间正序排"都会留错。
    */
    const N = 340
    const TIE = (i: number) => i >= 150 && i < 170
    const created = (i: number) => (TIE(i) ? NOW + 1_000 : NOW + ((i * 7919) % 10_000))
    const ids = seed(db, N, { createdAt: created })

    const expected = ids
      .map((id, i) => ({ id, t: created(i) }))
      .sort((a, b) => b.t - a.t || b.id - a.id)
      .slice(0, 300)
      .map((r) => r.id)
      .sort((a, b) => a - b)

    // 前置条件：那 20 张并列的卡**真的跨在第 300 名上**（一部分留、一部分删），
    // 否则"同时间按 id 倒序"这一层根本没被考到
    const tieIds = ids.filter((_, i) => TIE(i))
    const tieKept = tieIds.filter((id) => expected.includes(id))
    expect(tieKept.length).toBeGreaterThan(0)
    expect(tieKept.length).toBeLessThan(tieIds.length)

    expect(cleanupVocab(db, 'keep-recent')).toEqual({ removed: N - 300, total: 300 })
    const left = (db.prepare('SELECT id FROM vocab_items ORDER BY id').all() as Array<{ id: number }>).map(
      (r) => r.id,
    )
    expect(left).toEqual(expected)
  })

  it('不到 300 条：一条都不删', () => {
    seed(db, 120)
    expect(cleanupVocab(db, 'keep-recent')).toEqual({ removed: 0, total: 120 })
  })
})

describe('全部清除', () => {
  it('清空生词本和复习进度，记录作废', () => {
    seed(db, 1200)
    cleanupVocab(db, 'later')
    expect(cleanupVocab(db, 'all')).toEqual({ removed: 1200, total: 0 })
    expect(countVocab(db)).toBe(0)
    expect(reviewCount(db)).toBe(0)
    expect(noticeRow(db)).toBeNull()
  })
})

describe('review_state 连带删除', () => {
  const MODES: Array<Exclude<VocabCleanupMode, 'later'>> = ['keep-recent', 'mastered', 'all']

  /** 每张剩下的卡恰好一行复习进度，被删的卡一行都不剩 */
  function expectStateMatchesVocab(target: Db): void {
    const orphans = target
      .prepare('SELECT COUNT(*) AS n FROM review_state WHERE vocab_id NOT IN (SELECT id FROM vocab_items)')
      .get() as { n: number }
    expect(orphans.n).toBe(0)
    expect(reviewCount(target)).toBe(countVocab(target))
  }

  it.each(MODES)('%s：外键开着（正常连接）', (mode) => {
    seed(db, 320, { interval: (i) => (i % 2 ? 90 : 3) })
    cleanupVocab(db, mode)
    expectStateMatchesVocab(db)
  })

  /*
    ⚠️ 这一组才是真正盯住"显式 DELETE review_state"的：外键开着时，
    就算清理只删 vocab_items，级联也会替它把复习进度带走，上面那组照样绿。
    关掉外键（老版本 / 手工打开的连接就是这样）之后，只能靠那条显式的 DELETE。
  */
  it.each(MODES)('%s：外键关着，也不留孤儿复习进度', (mode) => {
    db.pragma('foreign_keys = OFF')
    seed(db, 320, { interval: (i) => (i % 2 ? 90 : 3) })
    const removed = cleanupVocab(db, mode).removed
    expect(removed).toBeGreaterThan(0)
    expectStateMatchesVocab(db)
  })
})

describe('ai_explains / study_days / 其余 settings 一律不动', () => {
  const MODES: VocabCleanupMode[] = ['keep-recent', 'mastered', 'all', 'later']

  function snapshot(target: Db) {
    return {
      explains: target.prepare('SELECT * FROM ai_explains ORDER BY key, kind').all(),
      days: target.prepare('SELECT * FROM study_days ORDER BY day').all(),
      settings: target
        .prepare('SELECT * FROM settings WHERE key <> ? ORDER BY key')
        .all(NOTICE_KEY),
    }
  }

  it.each(MODES)('%s', (mode) => {
    seed(db, 1100, { interval: (i) => (i % 3 ? 2 : 80) })
    const insExplain = db.prepare(
      `INSERT INTO ai_explains (key, kind, term, provider, model, prompt_version, text, created_at)
       VALUES (?, 'word', ?, 'openai-compatible', 'fake-model', 2, ?, ?)`,
    )
    for (const t of ['w0', 'w1', 'go']) insExplain.run(t, t, `讲解 ${t}`, NOW)
    const insDay = db.prepare('INSERT INTO study_days (day, ms, updated_at) VALUES (?, ?, ?)')
    insDay.run('2026-11-26', 1_234_567, NOW)
    insDay.run('2026-11-27', 2_345_678, NOW)
    const insSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    insSetting.run('study.timer.goalMs', '1800000')
    insSetting.run('llm.model', 'gpt-5.6-terra')
    insSetting.run('migration.v21.purged', '1')

    const before = snapshot(db)
    expect(before.explains).toHaveLength(3)

    cleanupVocab(db, mode)
    expect(snapshot(db)).toEqual(before)
  })
})

describe('wouldRemove 和真实清理删掉的行数完全相等', () => {
  /** 同一份数据：有新有旧、有掌握有没掌握、有没有复习状态的，收藏时间有并列 */
  function build(target: Db): void {
    seed(target, 1234, {
      interval: (i) => (i % 11 === 0 ? null : i % 5 === 0 ? 61 : i % 7 === 0 ? 60 : 4),
      createdAt: (i) => NOW + ((i * 104_729) % 900),
    })
  }

  it.each(['keep-recent', 'mastered', 'all'] as const)('%s', (mode) => {
    build(db)
    const view = vocabCountView(db)
    const key = mode === 'keep-recent' ? 'keepRecent' : mode
    expect(view.wouldRemove[key]).toBeGreaterThan(0)

    const { removed, total } = cleanupVocab(db, mode)
    expect(removed).toBe(view.wouldRemove[key])
    expect(total).toBe(view.total - removed)
    expect(countVocab(db)).toBe(view.total - removed)
  })

  it('三个数一次都给全，而且按库里现在的数据实算', () => {
    seed(db, 310, { interval: (i) => (i < 4 ? 61 : 1) })
    expect(vocabCountView(db).wouldRemove).toEqual({ keepRecent: 10, mastered: 4, all: 310 })
  })
})
