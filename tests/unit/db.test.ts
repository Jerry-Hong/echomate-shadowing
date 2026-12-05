import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'

/**
 * 注意：better-sqlite3 是原生模块。这里能在 Node 下跑，是因为当前
 * Node 与 Electron 的 ABI 恰好兼容。若某次升级后本文件报
 * NODE_MODULE_VERSION 不匹配，跑 `npm run rebuild`，
 * 并把 DB 相关断言挪到 E2E（在 Electron 进程内跑）。
 */
describe('SQLite schema', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-db-'))
    db = openDb(join(dir, 'test.db'))
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('建出 TDD §5 约定的全部表', () => {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>
    const names = rows.map((r) => r.name)
    for (const t of ['videos', 'shadow_units', 'vocab_items', 'review_state', 'settings']) {
      expect(names).toContain(t)
    }
  })

  it('重复打开同一个库不会报错（迁移幂等）', () => {
    const path = join(dir, 'again.db')
    openDb(path).close()
    expect(() => openDb(path).close()).not.toThrow()
  })

  it('video_id 唯一，重复插入被拒绝', () => {
    const insert = db.prepare(
      'INSERT INTO videos (video_id, url, title, created_at) VALUES (?, ?, ?, ?)',
    )
    insert.run('abc12345678', 'https://y', 'T', 1)
    expect(() => insert.run('abc12345678', 'https://y', 'T', 1)).toThrow(/UNIQUE/)
  })

  /**
   * **SQLite 的 `foreign_keys` 默认是关的**，每条连接各自开。
   * 关着的话 `ON DELETE CASCADE` 不报错、只是不生效：删视频之后
   * cues / shadow_units 变成一堆永远读不到的孤儿行，库越删越大。
   *
   * 下面那条级联用例间接依赖这个前提，但前提本身没被断言过——
   * 哪天有人在 openDb 里挪掉这一行，级联用例会红，而红的地方
   * 指向的是"删除逻辑"，不是真正的原因。视频库删除整个建立在它上面（v2-M2 §4A.2）。
   */
  it('连接上开着 PRAGMA foreign_keys（级联的前提）', () => {
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
  })

  it('外键级联：删视频会带走跟读单元', () => {
    const { lastInsertRowid: vid } = db
      .prepare('INSERT INTO videos (video_id, url, title, created_at) VALUES (?,?,?,?)')
      .run('abc12345678', 'https://y', 'T', 1)
    db.prepare(
      'INSERT INTO shadow_units (video_id, idx, text, start_ms, end_ms) VALUES (?,?,?,?,?)',
    ).run(vid, 0, 'hello', 0, 1000)

    db.prepare('DELETE FROM videos WHERE id = ?').run(vid)
    const left = db.prepare('SELECT COUNT(*) c FROM shadow_units').get() as { c: number }
    expect(left.c).toBe(0)
  })

  it('vocab kind 只接受约定的三种', () => {
    const insert = db.prepare(
      'INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES (?,?,?,?)',
    )
    expect(() => insert.run('hello', 'word', '{}', 1)).not.toThrow()
    expect(() => insert.run('hello', 'paragraph', '{}', 1)).toThrow(/CHECK/)
  })

  it('到期查询能按 due_at 取出今日该复习的词条', () => {
    const now = 1_700_000_000_000
    const { lastInsertRowid: vocabId } = db
      .prepare('INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES (?,?,?,?)')
      .run('serendipity', 'word', '{}', now)
    db.prepare('INSERT INTO review_state (vocab_id, due_at) VALUES (?, ?)').run(
      vocabId,
      now - 1000,
    )

    const due = db.prepare('SELECT vocab_id FROM review_state WHERE due_at <= ?').all(now)
    expect(due).toHaveLength(1)
  })
})

/**
 * 补列要作用在**库里已经有数据的老表**上（v2-M2 §4A.3）。
 *
 * 只在空库上跑一遍是不够的：`CREATE TABLE IF NOT EXISTS` 对已存在的表
 * 一个字都不改，所以"我这儿好好的"到有历史数据的机器上就是
 * `no such column: last_opened_at`——而那台机器正是用户自己的机器。
 * 这里刻意手搓一张**没有这一列**的 videos 表、塞进一行，再用 openDb 打开。
 */
describe('老库补列（videos.last_opened_at）', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-db-old-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** 造一个 v2-M2 之前的库：videos 表没有 last_opened_at，并且里面已经有数据 */
  function legacyDb(path: string): void {
    const old = new Database(path)
    old.exec(`
      CREATE TABLE videos (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        video_id         TEXT NOT NULL UNIQUE,
        url              TEXT NOT NULL,
        title            TEXT NOT NULL,
        duration_ms      INTEGER NOT NULL DEFAULT 0,
        raw_captions     TEXT,
        caption_source   TEXT,
        has_word_timings INTEGER NOT NULL DEFAULT 0,
        punctuated       INTEGER NOT NULL DEFAULT 0,
        segment_sig      TEXT,
        created_at       INTEGER NOT NULL
      );
    `)
    old
      .prepare('INSERT INTO videos (video_id, url, title, created_at) VALUES (?,?,?,?)')
      .run('oldvideo123', 'https://y/oldvideo123', '老视频', 1_600_000_000_000)
    old.close()
  }

  it('打开老库会把列补上，老行的值是 NULL（不是编出来的时间）', () => {
    const path = join(dir, 'legacy.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      const cols = (db.pragma('table_info(videos)') as Array<{ name: string }>).map((c) => c.name)
      expect(cols).toContain('last_opened_at')

      // 给个假默认值会让"最后打开时间"撒谎，而列表上只表现为顺序怪怪的。
      // 老行就该是 NULL，由读的那一侧用 created_at 兜底。
      const row = db
        .prepare('SELECT last_opened_at FROM videos WHERE video_id = ?')
        .get('oldvideo123') as { last_opened_at: number | null }
      expect(row.last_opened_at).toBeNull()
    } finally {
      db.close()
    }
  })

  it('老库打开两次也不会重复补列', () => {
    const path = join(dir, 'twice.db')
    legacyDb(path)
    openDb(path).close()
    expect(() => openDb(path).close()).not.toThrow()
  })
})

/**
 * 新增表也要在**带着历史数据的老库**上验（v2-M3 §5.4）。
 *
 * `CREATE TABLE IF NOT EXISTS` 在空库上永远绿，所以"新表建不出来"
 * 这种事只会在用户自己那台攒了几个月数据的机器上出现。
 * 这里刻意手搓一个**没有 study_days**、但别的表里有数据的库，再用 openDb 打开。
 */
describe('老库升级（新增 study_days 表）', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-db-study-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** 造一个 v2-M3 之前的库：没有 study_days，videos / vocab_items / settings 里有数据 */
  function legacyDb(path: string): void {
    const old = new Database(path)
    old.exec(`
      CREATE TABLE videos (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        video_id         TEXT NOT NULL UNIQUE,
        url              TEXT NOT NULL,
        title            TEXT NOT NULL,
        duration_ms      INTEGER NOT NULL DEFAULT 0,
        caption_source   TEXT,
        has_word_timings INTEGER NOT NULL DEFAULT 0,
        punctuated       INTEGER NOT NULL DEFAULT 0,
        segment_sig      TEXT,
        last_opened_at   INTEGER,
        created_at       INTEGER NOT NULL
      );
      CREATE TABLE vocab_items (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        term       TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('word', 'phrase', 'sentence')),
        video_id   INTEGER REFERENCES videos(id) ON DELETE SET NULL,
        context    TEXT,
        card_json  TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    old
      .prepare('INSERT INTO videos (video_id, url, title, created_at) VALUES (?,?,?,?)')
      .run('oldvideo123', 'https://y/oldvideo123', '老视频', 1_600_000_000_000)
    old
      .prepare(
        "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('honored','word','{}',?)",
      )
      .run(1_600_000_000_000)
    old.prepare("INSERT INTO settings (key, value) VALUES ('shadow.pauseMs', '900')").run()
    old.close()
  }

  it('打开老库会把 study_days 建出来，而且是空的', () => {
    const path = join(dir, 'legacy.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      expect(db.prepare('SELECT COUNT(*) n FROM study_days').get()).toEqual({ n: 0 })

      const cols = (db.pragma('table_info(study_days)') as Array<{ name: string }>).map(
        (c) => c.name,
      )
      expect(cols.sort()).toEqual(['day', 'ms', 'updated_at'])
    } finally {
      db.close()
    }
  })

  it('老数据一行没动：视频、生词、设置都还在', () => {
    const path = join(dir, 'keeps.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      expect(db.prepare('SELECT title FROM videos WHERE video_id = ?').get('oldvideo123')).toEqual({
        title: '老视频',
      })
      expect(db.prepare('SELECT COUNT(*) n FROM vocab_items').get()).toEqual({ n: 1 })
      expect(db.prepare("SELECT value FROM settings WHERE key = 'shadow.pauseMs'").get()).toEqual({
        value: '900',
      })
    } finally {
      db.close()
    }
  })

  /** 已经有学习记录的库再打开，记录不能被 CREATE TABLE 冲掉 */
  it('已经有学习记录时，再打开不会把记录清掉', () => {
    const path = join(dir, 'again.db')
    legacyDb(path)

    const first = openDb(path)
    first.prepare("INSERT INTO study_days (day, ms, updated_at) VALUES ('2026-10-12', 61234, 1)").run()
    first.close()

    const second = openDb(path)
    try {
      expect(second.prepare("SELECT ms FROM study_days WHERE day = '2026-10-12'").get()).toEqual({
        ms: 61_234,
      })
    } finally {
      second.close()
    }
  })
})

/**
 * AI 解词的缓存表也要在**带着历史数据的老库**上验（v2.1-M3-2 §6.4）。
 *
 * 记忆点：**测试要覆盖库里已有的旧数据**——每条测试都从空库开始的话，
 * "带着历史数据升级"这条真实路径一次都没被走过。而 `ai_explains` 是
 * 2.1.0 新加的表，所有现有用户的库里都**没有**它：这条路径上出问题
 * 不会发生在我这儿，只会发生在他们那儿。
 */
describe('老库升级（新增 ai_explains 表）', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-db-explain-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** 造一个 2.1.0 之前的库：没有 ai_explains，生词本和设置里有数据 */
  function legacyDb(path: string): void {
    const old = new Database(path)
    old.exec(`
      CREATE TABLE vocab_items (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        term       TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('word', 'phrase', 'sentence')),
        video_id   INTEGER,
        context    TEXT,
        card_json  TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    old
      .prepare(
        "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('honored','word','{\"term\":\"honored\"}',?)",
      )
      .run(1_600_000_000_000)
    old.prepare("INSERT INTO settings (key, value) VALUES ('llm.model', 'gpt-4o')").run()
    old.close()
  }

  it('打开老库会把 ai_explains 建出来，而且是空的', () => {
    const path = join(dir, 'legacy.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      expect(db.prepare('SELECT COUNT(*) n FROM ai_explains').get()).toEqual({ n: 0 })

      const cols = (db.pragma('table_info(ai_explains)') as Array<{ name: string }>).map(
        (c) => c.name,
      )
      expect(cols).toContain('prompt_version')
      expect(cols).toContain('video_title')
      expect(cols).toContain('context')
    } finally {
      db.close()
    }
  })

  it('老数据一行没动：生词本和设置都还在', () => {
    const path = join(dir, 'keeps.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      expect(db.prepare('SELECT COUNT(*) n FROM vocab_items').get()).toEqual({ n: 1 })
      expect(db.prepare("SELECT value FROM settings WHERE key = 'llm.model'").get()).toEqual({
        value: 'gpt-4o',
      })
    } finally {
      db.close()
    }
  })

  /** 已经有讲解缓存的库再打开，缓存不能被 CREATE TABLE 冲掉 */
  it('已经有讲解缓存时，再打开不会把它清掉', () => {
    const path = join(dir, 'again.db')
    legacyDb(path)

    const first = openDb(path)
    first
      .prepare(
        "INSERT INTO ai_explains (key, kind, term, provider, model, prompt_version, text, created_at) VALUES ('go','word','go','openai-compatible','gpt-4o',1,'讲解正文',1)",
      )
      .run()
    first.close()

    const second = openDb(path)
    try {
      expect(
        second.prepare("SELECT text FROM ai_explains WHERE key = 'go' AND kind = 'word'").get(),
      ).toEqual({ text: '讲解正文' })
    } finally {
      second.close()
    }
  })
})

/**
 * 生词本的 `search_text` 补列也要在**带着历史数据的老库**上验
 * （v2.1-M3-5 §6.8，Xixi 2026-11-06 要求覆盖"从没有这一列的旧库起跑"）。
 *
 * 记忆点：**测试要覆盖库里已有的旧数据**。这一列和前面几条补列有个区别——
 * 它不只要"列在"，还要**有人去填**：填不上的表现是用户升级之后
 * 以前收藏的词**按中文一个都搜不到**，而界面上只显示"没有匹配"。
 * 填的那一步（`backfillSearchText`）在 vocab.test.ts 里逐条钉着，
 * 真实启动时跑不跑得到在 e2e 里（tests/e2e/vocab.spec.ts 的老库那一组）。
 */
describe('老库补列（vocab_items.search_text）', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-db-searchtext-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** 造一个 v2.1-M3-5 之前的库：vocab_items 没有 search_text，而且里面已经有词 */
  function legacyDb(path: string): void {
    const old = new Database(path)
    old.exec(`
      CREATE TABLE vocab_items (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        term       TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('word', 'phrase', 'sentence')),
        video_id   INTEGER,
        context    TEXT,
        card_json  TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE review_state (
        vocab_id         INTEGER PRIMARY KEY,
        easiness         REAL NOT NULL DEFAULT 2.5,
        interval_days    INTEGER NOT NULL DEFAULT 0,
        repetitions      INTEGER NOT NULL DEFAULT 0,
        lapses           INTEGER NOT NULL DEFAULT 0,
        due_at           INTEGER NOT NULL,
        last_reviewed_at INTEGER
      );
    `)
    old
      .prepare(
        "INSERT INTO vocab_items (term, kind, context, card_json, created_at) VALUES ('college','word','I never graduated from college.','{\"term\":\"college\",\"kind\":\"word\",\"senses\":[],\"expressions\":[]}',?)",
      )
      .run(1_600_000_000_000)
    old
      .prepare(
        'INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at) VALUES (1, 2.8, 15, 3, 0, ?, ?)',
      )
      .run(1_700_000_000_000, 1_690_000_000_000)
    old.close()
  }

  it('打开老库会把列补上，老行的值是 NULL（等着回填）', () => {
    const path = join(dir, 'legacy.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      const cols = (db.pragma('table_info(vocab_items)') as Array<{ name: string }>).map(
        (c) => c.name,
      )
      expect(cols).toContain('search_text')

      /*
        ⚠️ 老行就该是 NULL，不是空串：空串和"拼出来确实是空的"分不开，
        而回填只认 `IS NULL`——给个空串默认值的话，回填会**一行都不补**，
        于是老词全都搜不到，而且列明明在、看不出哪儿错了。
      */
      const row = db.prepare("SELECT search_text FROM vocab_items WHERE term = 'college'").get() as {
        search_text: string | null
      }
      expect(row.search_text).toBeNull()
    } finally {
      db.close()
    }
  })

  it('老数据一行没动：词条、原句、复习进度都还在', () => {
    const path = join(dir, 'keeps.db')
    legacyDb(path)

    const db = openDb(path)
    try {
      expect(db.prepare("SELECT context FROM vocab_items WHERE term = 'college'").get()).toEqual({
        context: 'I never graduated from college.',
      })
      // 补一列不许碰复习进度（和 syncVocabExplain 那条红线同一个要求）
      expect(
        db.prepare('SELECT interval_days, repetitions FROM review_state WHERE vocab_id = 1').get(),
      ).toEqual({ interval_days: 15, repetitions: 3 })
    } finally {
      db.close()
    }
  })

  it('老库打开两次也不会重复补列', () => {
    const path = join(dir, 'twice.db')
    legacyDb(path)
    openDb(path).close()
    expect(() => openDb(path).close()).not.toThrow()
  })
})
