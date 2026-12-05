import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { PURGED_KEY, purgeLegacyVocabOnce } from '../../electron/main/services/migrate-v21'
import {
  buildV20Data,
  readKept,
  sha256,
  sortedDays,
  writeV20Library,
  type V20Data,
} from '../fixtures/v20-library'

/**
 * 升级清库（v2.1-M5 §8.3 / §8.5）。
 *
 * 从一个**手搓的 v2.0 库**起跑（带旧卡片 + 复习进度 + 学习时长 + 设置 + 录音），
 * 走和应用启动同一个顺序：`openDb`（补列、建新表）→ `purgeLegacyVocabOnce`。
 *
 * 这一组证的是**逻辑**；"启动时真的调了它"只有 e2e 看得见（tests/e2e/upgrade.spec.ts，
 * M4 "分开都对、接线断了全绿"的教训）。
 */
describe('升级清库：从 v2.0 旧库升级（§8.5）', () => {
  let dir: string
  let db: Db
  let data: V20Data

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-migrate-'))
    data = buildV20Data()
    writeV20Library(dir, data)
    db = openDb(join(dir, 'shadow.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('起跑前：旧库里确实有旧卡片和复习进度（不然"清空"什么都证明不了）', () => {
    const before = readKept(db, dir)
    expect(before.vocabCount).toBe(4)
    expect(before.reviewCount).toBe(3)
    expect(before.settings[PURGED_KEY]).toBeUndefined()
  })

  it('openDb 本身不清库、不写标记（清库刻意不放进 openDb，见 migrate-v21.ts 文件头）', () => {
    // beforeEach 已经 openDb 过一次；再开一次也一样
    openDb(join(dir, 'shadow.db')).close()
    const kept = readKept(db, dir)
    expect(kept.vocabCount).toBe(4)
    expect(kept.reviewCount).toBe(3)
    expect(kept.settings[PURGED_KEY]).toBeUndefined()
  })

  it('旧卡片和复习进度清空，返回删掉的条数', () => {
    expect(purgeLegacyVocabOnce(db)).toEqual({ ran: true, vocab: 4, review: 3 })
    const kept = readKept(db, dir)
    expect(kept.vocabCount).toBe(0)
    expect(kept.reviewCount).toBe(0)
  })

  it('study_days 一天没少：和升级前逐行相等（哪天、多少毫秒、更新时间）', () => {
    purgeLegacyVocabOnce(db)
    expect(readKept(db, dir).studyDays).toEqual(sortedDays(data))
  })

  it('settings 一个键没丢、一个值没变，只多了 migration.v21.purged = "1"', () => {
    purgeLegacyVocabOnce(db)
    expect(readKept(db, dir).settings).toEqual({ ...data.settings, [PURGED_KEY]: '1' })
  })

  it('录音：索引行逐行相等，磁盘上的文件都在、内容没变', () => {
    purgeLegacyVocabOnce(db)
    const kept = readKept(db, dir)
    expect(kept.recordings).toEqual(data.recordings)
    expect(kept.recordingFiles).toEqual(data.recordingBytes.map(sha256))
  })

  it('视频 / 字幕 / 跟读单元 / 标点缓存的行数不变', () => {
    purgeLegacyVocabOnce(db)
    expect(readKept(db, dir).counts).toEqual(data.counts)
  })

  it('只执行一次：再跑一遍，升级之后新收藏的卡和复习进度一个都不删', () => {
    purgeLegacyVocabOnce(db)

    // 升级之后用户新收藏了一张（2.1 的形状：ai = null，带 search_text）
    const id = Number(
      db
        .prepare(
          `INSERT INTO vocab_items (term, kind, video_id, context, card_json, created_at, search_text)
           VALUES ('college', 'word', NULL, 'I went to college.', ?, ?, 'college 大学')`,
        )
        .run(JSON.stringify({ term: 'college', kind: 'word', ai: null, explain: null }), 1_800_000_000_000)
        .lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at)
       VALUES (?, 2.6, 3, 2, 0, ?, ?)`,
    ).run(id, 1_800_100_000_000, 1_800_000_000_000)
    const settingsBefore = readKept(db, dir).settings

    // 第二次启动
    expect(purgeLegacyVocabOnce(db)).toEqual({ ran: false, vocab: 0, review: 0 })

    const kept = readKept(db, dir)
    expect(kept.vocabCount).toBe(1)
    expect(kept.reviewCount).toBe(1)
    expect(kept.settings).toEqual(settingsBefore)
  })

  it('清到一半出错：整体回滚，旧卡片、复习进度都还在，标记没写（下次启动重来）', () => {
    // 让 DELETE FROM vocab_items 当场失败；它排在 DELETE FROM review_state 之后
    db.exec(`CREATE TRIGGER boom BEFORE DELETE ON vocab_items BEGIN SELECT RAISE(ABORT, 'boom'); END;`)

    expect(() => purgeLegacyVocabOnce(db)).toThrow(/boom/)

    const kept = readKept(db, dir)
    expect(kept.reviewCount, '先删的 review_state 没回滚').toBe(3)
    expect(kept.vocabCount).toBe(4)
    expect(kept.settings[PURGED_KEY]).toBeUndefined()

    // 修好之后下次启动照常清
    db.exec('DROP TRIGGER boom')
    expect(purgeLegacyVocabOnce(db)).toEqual({ ran: true, vocab: 4, review: 3 })
  })
})

describe('升级清库：标记与边界', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-migrate-'))
    db = openDb(join(dir, 'shadow.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const marker = () =>
    (db.prepare('SELECT value FROM settings WHERE key = ?').get(PURGED_KEY) as { value: string } | undefined)
      ?.value

  it('新装的空库：删 0 行，照样写上标记', () => {
    expect(purgeLegacyVocabOnce(db)).toEqual({ ran: true, vocab: 0, review: 0 })
    expect(marker()).toBe('1')
  })

  it("标记写成 'true' 也算已执行（settings 布尔约定两种写法都认）", () => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(PURGED_KEY, 'true')
    db.prepare(
      "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('keep', 'word', '{}', 1)",
    ).run()
    expect(purgeLegacyVocabOnce(db).ran).toBe(false)
    expect((db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n).toBe(1)
  })

  it('孤儿复习进度（vocab_id 已不存在）也清掉：review_state 是显式删的，不只靠级联', () => {
    // 外键关着写进去，模拟老版本留下的孤儿行
    const raw = new Database(join(dir, 'shadow.db'))
    raw.pragma('foreign_keys = OFF')
    raw
      .prepare(
        'INSERT INTO review_state (vocab_id, interval_days, due_at) VALUES (999, 4, 1)',
      )
      .run()
    raw.close()

    expect(purgeLegacyVocabOnce(db)).toEqual({ ran: true, vocab: 0, review: 1 })
    expect((db.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n).toBe(0)
  })
})
