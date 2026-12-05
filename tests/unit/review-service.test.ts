import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_REVIEW_CONFIG } from '@shared/review'
import type { LookupCard } from '@shared/types'
import { openDb, type Db } from '../../electron/main/services/db'
import { findReviewState, saveReviewState } from '../../electron/main/services/review'
import { dueQueue, gradeEntry, overview } from '../../electron/main/services/review-service'
import { readReviewConfig, writeReviewConfig } from '../../electron/main/services/settings'
import { DAY_MS, initialReviewState } from '../../electron/main/services/srs'
import { saveVocab } from '../../electron/main/services/vocab'

const NOW = 1_700_000_000_000

function card(term: string): LookupCard {
  return {
    term,
    kind: 'word',
    context: `A sentence with ${term}.`,
    videoId: null,
    pronunciation: { ipa: null, audioUrl: null, source: null },
    senses: [{ zh: `${term} 的释义`, example: `Example ${term}.`, exampleZh: '中译' }],
    expressions: [],
    sentence: null,
    ai: { provider: 'openai-compatible', model: 'fake' },
    explain: null,
    createdAt: NOW,
  }
}

describe('gradeEntry', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rsvc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('答「记得」→ 进度 +1，明天再来（SM-2 第一轮就是 1 天）', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)

    const res = gradeEntry(db, entry.id, 'known', NOW)

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.state.repetitions).toBe(1)
    expect(res.state.intervalDays).toBe(1)
    expect(res.state.dueAt).toBe(NOW + DAY_MS)
    expect(res.state.lastReviewedAt).toBe(NOW)
  })

  it('答「忘了」→ 进度清零、记一次失误、明天重来', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)
    saveReviewState(db, entry.id, {
      ...initialReviewState(NOW),
      repetitions: 3,
      intervalDays: 15,
    })

    const res = gradeEntry(db, entry.id, 'forgot', NOW)

    expect(res.ok && res.state.repetitions).toBe(0)
    expect(res.ok && res.state.lapses).toBe(1)
    expect(res.ok && res.state.dueAt).toBe(NOW + DAY_MS)
  })

  /**
   * 「模糊」必须落在 SM-2 的 >= 3 那一侧：它是"想起来了但费劲"，不是忘了。
   * 落错边的话进度会一直被清零，间隔永远涨不上去——而界面上完全看不出来。
   */
  it('答「模糊」仍然算答对：进度继续往前，不清零', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)

    const res = gradeEntry(db, entry.id, 'vague', NOW)

    expect(res.ok && res.state.repetitions).toBe(1)
    expect(res.ok && res.state.lapses).toBe(0)
    // 但比「记得」更难，easiness 会降下来
    expect(res.ok && res.state.easiness).toBeLessThan(2.5)
  })

  it('评分结果真的落库了，不只是返回给界面', () => {
    const entry = saveVocab(db, card('serendipity'), NOW)
    gradeEntry(db, entry.id, 'known', NOW)

    expect(findReviewState(db, entry.id)?.repetitions).toBe(1)
  })

  it('词条不存在时返回结构化错误，不抛异常穿透 IPC', () => {
    const res = gradeEntry(db, 999, 'known', NOW)
    expect(res).toMatchObject({ ok: false, error: { code: 'UNKNOWN' } })
  })

  /** 老词条（M6 收藏、还没有 review_state 行）评分时要能补建 */
  it('没有复习状态的老词条也能评分，状态当场补建', () => {
    const entry = saveVocab(db, card('legacy'), NOW)
    db.prepare('DELETE FROM review_state WHERE vocab_id = ?').run(entry.id)

    const res = gradeEntry(db, entry.id, 'known', NOW)

    expect(res.ok && res.state.repetitions).toBe(1)
    expect(findReviewState(db, entry.id)).not.toBeNull()
  })
})

describe('gradeEntry · 复习节奏', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rsvc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 把词条推到第三轮，这时间隔才由 easiness 决定，缩放看得出来 */
  function atThirdRound() {
    const entry = saveVocab(db, card('serendipity'), NOW)
    saveReviewState(db, entry.id, {
      ...initialReviewState(NOW),
      repetitions: 2,
      intervalDays: 6,
    })
    return entry
  }

  it('加强练：同一个记忆曲线，下次到期提前', () => {
    const entry = atThirdRound()
    writeReviewConfig(db, { pace: 'intensive', dailyLimit: 30 })

    const res = gradeEntry(db, entry.id, 'known', NOW)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const autoDays = res.state.intervalDays
    expect(res.state.dueAt).toBe(NOW + Math.round(autoDays * 0.5 * DAY_MS))
  })

  it('轻松练：下次到期推后', () => {
    const entry = atThirdRound()
    writeReviewConfig(db, { pace: 'relaxed', dailyLimit: 30 })

    const res = gradeEntry(db, entry.id, 'known', NOW)
    expect(res.ok && res.state.dueAt).toBe(
      NOW + Math.round((res.ok ? res.state.intervalDays : 0) * 1.8 * DAY_MS),
    )
  })

  /**
   * 关键：缩放**只**影响 dueAt，绝不写回 intervalDays。
   * 写回去的话缩放会在每一轮上复利叠加，改回「按记忆曲线」也回不来了。
   */
  it('缩放不写回 intervalDays——记忆曲线本身始终是那条曲线', () => {
    const intensive = (() => {
      const e = atThirdRound()
      writeReviewConfig(db, { pace: 'intensive', dailyLimit: 30 })
      const r = gradeEntry(db, e.id, 'known', NOW)
      return r.ok ? r.state.intervalDays : -1
    })()

    db.prepare('DELETE FROM vocab_items').run()

    const auto = (() => {
      const e = atThirdRound()
      writeReviewConfig(db, { pace: 'auto', dailyLimit: 30 })
      const r = gradeEntry(db, e.id, 'known', NOW)
      return r.ok ? r.state.intervalDays : -2
    })()

    expect(intensive).toBe(auto)
  })

  it('「忘了」不受节奏影响——忘了就是明天重来，不因为选了轻松就拖到后天', () => {
    const entry = atThirdRound()
    writeReviewConfig(db, { pace: 'relaxed', dailyLimit: 30 })

    const res = gradeEntry(db, entry.id, 'forgot', NOW)
    expect(res.ok && res.state.dueAt).toBe(NOW + DAY_MS)
  })
})

describe('dueQueue / overview', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rsvc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('队列受每日上限约束——积压两百条时一次弹出来只会让人直接关掉', () => {
    for (let i = 0; i < 10; i++) saveVocab(db, card(`w${i}`), NOW - i * 1000)
    writeReviewConfig(db, { pace: 'auto', dailyLimit: 3 })

    expect(dueQueue(db, NOW)).toHaveLength(3)
  })

  it('上限为 0 表示不限', () => {
    for (let i = 0; i < 10; i++) saveVocab(db, card(`w${i}`), NOW - i * 1000)
    writeReviewConfig(db, { pace: 'auto', dailyLimit: 0 })

    expect(dueQueue(db, NOW)).toHaveLength(10)
  })

  it('overview 一次把两个页面要的都给全：列表 + 队列 + 汇总 + 配置', () => {
    saveVocab(db, card('a'), NOW - 1000)
    saveVocab(db, card('b'), NOW)

    const v = overview(db, NOW)

    expect(v.items.map((i) => i.entry.term)).toEqual(['b', 'a'])
    expect(v.due.map((i) => i.entry.term)).toEqual(['a', 'b'])
    expect(v.summary).toEqual({ due: 2, total: 2, fresh: 2 })
    expect(v.config).toEqual(DEFAULT_REVIEW_CONFIG)
  })
})

describe('复习配置的读写', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-rsvc-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('没存过时是默认值', () => {
    expect(readReviewConfig(db)).toEqual(DEFAULT_REVIEW_CONFIG)
  })

  it('存了就读得回来', () => {
    writeReviewConfig(db, { pace: 'relaxed', dailyLimit: 10 })
    expect(readReviewConfig(db)).toEqual({ pace: 'relaxed', dailyLimit: 10 })
  })

  it('脏数据回落到默认，不让它把排程搞乱', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('review.pace', 'nonsense')").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('review.dailyLimit', 'abc')").run()

    expect(readReviewConfig(db)).toEqual(DEFAULT_REVIEW_CONFIG)
  })

  it('负数上限当作不限，不会算出一个空队列', () => {
    writeReviewConfig(db, { pace: 'auto', dailyLimit: -5 })
    expect(readReviewConfig(db).dailyLimit).toBe(0)
  })
})
