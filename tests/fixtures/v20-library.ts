import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 手搓一个 **v2.0 的用户库**（v2.1-M5 §8.5）：带旧格式卡片 + 复习进度 + 学习时长 + 设置 + 录音。
 *
 * 记忆点：**每条测试都从空库开始，会漏掉"带着历史数据升级"这条真实路径**。
 * 升级清库错一次就没了（协作规则 3），所以要从一个长得像 2.0 的库起跑，
 * 证明"该清的清了、该留的一个没少"。
 *
 * ## ⚠️ 表结构是手写的，不能用 openDb()
 *
 * openDb 一跑就补列、建 `ai_explains`，于是又变成"从新库起跑"（db.test.ts 那几组老库用例同一个写法）。
 * 下面的 DDL 抄自 **`v2.0.0` tag 的 electron/main/services/db.ts**（`git show v2.0.0:electron/main/services/db.ts`），
 * 再加上 2.0 的 `ensureColumn` 会补出来的两列（`videos.last_opened_at`、`shadow_units.speaker_change`），
 * 也就是 2.0 用户库的真实形状：`vocab_items` **没有** `search_text`、**没有** `ai_explains` 表。
 *
 * ## 数据怎么造
 *
 * `buildV20Data(now)` 返回一份纯数据，`writeV20Library` 把它写进库和磁盘。
 * 用例拿**同一份数据**当"升级前的样子"去比——除了"今天"那一行学习记录按 `now` 算，
 * 别的全是固定值，所以测试这一侧再调一次 `buildV20Data()` 得到的就是写进去的那一份。
 *
 * 这个文件被 tests/unit/migrate-v21.test.ts 和 tests/e2e（fixtures.ts / upgrade.spec.ts）共用：
 * 单测证逻辑，e2e 证"启动时真的跑了"。
 */

export const V20_DDL = `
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
  created_at       INTEGER NOT NULL,
  last_opened_at   INTEGER
);
CREATE TABLE cues (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id   INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  idx        INTEGER NOT NULL,
  text       TEXT NOT NULL,
  start_ms   INTEGER NOT NULL,
  end_ms     INTEGER NOT NULL,
  words_json TEXT,
  UNIQUE (video_id, idx)
);
CREATE INDEX idx_cues_video ON cues(video_id, idx);
CREATE TABLE shadow_units (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id       INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  idx            INTEGER NOT NULL,
  text           TEXT NOT NULL,
  start_ms       INTEGER NOT NULL,
  end_ms         INTEGER NOT NULL,
  speaker_change INTEGER NOT NULL DEFAULT 0,
  UNIQUE (video_id, idx)
);
CREATE TABLE punctuation (
  video_id    TEXT PRIMARY KEY,
  source_hash TEXT NOT NULL,
  text        TEXT NOT NULL,
  model       TEXT,
  created_at  INTEGER NOT NULL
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
CREATE TABLE review_state (
  vocab_id         INTEGER PRIMARY KEY REFERENCES vocab_items(id) ON DELETE CASCADE,
  easiness         REAL NOT NULL DEFAULT 2.5,
  interval_days    INTEGER NOT NULL DEFAULT 0,
  repetitions      INTEGER NOT NULL DEFAULT 0,
  lapses           INTEGER NOT NULL DEFAULT 0,
  due_at           INTEGER NOT NULL,
  last_reviewed_at INTEGER
);
CREATE INDEX idx_review_due ON review_state(due_at);
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE study_days (
  day        TEXT PRIMARY KEY,
  ms         INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE recordings (
  video_id    TEXT    NOT NULL,
  unit_index  INTEGER NOT NULL,
  file        TEXT    NOT NULL,
  bytes       INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  text        TEXT    NOT NULL,
  seg_sig     TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (video_id, unit_index)
);
`

const DAY_MS = 86_400_000
/** 历史数据一律用固定时间：2023-11 前后，和"今天"无关，测试两侧算出来一样 */
const T0 = 1_700_000_000_000

/** 本地日期 YYYY-MM-DD（自己拼，不从被测代码 import——理由同 study.spec.ts 的 todayHere） */
export function localDay(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export const V20_VIDEO_ID = 'v20vid00001'

/** 今天那一行学习记录：23 分钟整，计时器显示 `23:00` */
export const V20_TODAY_MS = 23 * 60_000

export interface StudyDayRow {
  day: string
  ms: number
  updated_at: number
}
export interface RecordingRow {
  video_id: string
  unit_index: number
  file: string
  bytes: number
  duration_ms: number
  start_ms: number
  end_ms: number
  text: string
  seg_sig: string | null
  created_at: number
}

export interface V20Data {
  studyDays: StudyDayRow[]
  settings: Record<string, string>
  recordings: RecordingRow[]
  /** 每个录音文件的内容（下标对应 recordings） */
  recordingBytes: Uint8Array[]
  /** 旧格式卡片条数 / 有复习进度的条数（升级后都应是 0） */
  vocabCount: number
  reviewCount: number
  /** 视频 / 字幕 / 跟读单元 / 标点缓存的行数（升级后不许变） */
  counts: { videos: number; cues: number; shadow_units: number; punctuation: number }
}

/** v2.0 的 `LookupCard`：ai 有值、senses / expressions 是模型一次性给的，没有 explain 字段 */
function oldCard(term: string, kind: 'word' | 'phrase', context: string, createdAt: number) {
  return {
    term,
    kind,
    context,
    videoId: V20_VIDEO_ID,
    pronunciation: { ipa: kind === 'word' ? '/ˈsʌmθɪŋ/' : null, audioUrl: null, source: 'dict' },
    senses: [{ zh: `（旧卡）${term} 的释义`, example: context, exampleZh: '旧格式例句翻译' }],
    expressions: [{ text: `${term} expression`, register: 'neutral', zh: '旧格式常见表达' }],
    sentence: null,
    ai: { provider: 'openai-compatible', model: 'gpt-4o' },
    createdAt,
  }
}

function oldSentenceCard(term: string, createdAt: number) {
  return {
    term,
    kind: 'sentence',
    context: term,
    videoId: V20_VIDEO_ID,
    pronunciation: { ipa: null, audioUrl: null, source: null },
    senses: [],
    expressions: [],
    sentence: {
      translation: '旧格式整句翻译',
      analysis: '旧格式整句解析',
      points: [{ text: 'walk you through', kind: 'phrase', zh: '带你过一遍' }],
    },
    ai: { provider: 'openai-compatible', model: 'gpt-4o' },
    createdAt,
  }
}

const CARDS = [
  { term: 'attach', kind: 'word' as const, context: 'And then I attach the debugger.' },
  { term: 'seek out', kind: 'phrase' as const, context: 'You seek out the people you want to sound like.' },
  { term: 'overnight', kind: 'word' as const, context: 'What broke overnight.' },
]
const SENTENCE = "Today I'm going to walk you through a whole day of work."

/**
 * 复习进度：一张刚复习、一张早就到期、一张"已掌握"（间隔 75 天）。
 * 句子卡**没有**复习进度——v2 早期收藏的卡确实没有状态行（review.ts 文件头那条）。
 */
const REVIEW_PLAN = [
  { easiness: 2.5, interval: 1, reps: 1, lapses: 0, due: T0 + DAY_MS, last: T0 },
  { easiness: 2.36, interval: 6, reps: 2, lapses: 1, due: T0 - 3 * DAY_MS, last: T0 - 9 * DAY_MS },
  { easiness: 2.8, interval: 75, reps: 6, lapses: 0, due: T0 + 40 * DAY_MS, last: T0 - 35 * DAY_MS },
]

export function buildV20Data(now = Date.now()): V20Data {
  /*
    学习记录：今天 + 几个过去的日子，每天毫秒数都不一样（"逐行相等"才有分辨力），
    带不到一秒的零头（study_days 存毫秒，见 db.ts 那张表的注释）。
  */
  const studyDays: StudyDayRow[] = [
    { day: localDay(now), ms: V20_TODAY_MS, updated_at: T0 },
    { day: '2023-11-10', ms: 41 * 60_000 + 517, updated_at: T0 - 4 * DAY_MS },
    { day: '2023-11-12', ms: 12 * 60_000 + 3_001, updated_at: T0 - 2 * DAY_MS },
    { day: '2023-11-13', ms: 64 * 60_000 + 999, updated_at: T0 - DAY_MS },
  ]

  /* 2.0 会写的那些键，值都是合法的（不合法的值读的时候会被 sanitize 回默认，但不会被改写） */
  const settings: Record<string, string> = {
    'llm.provider': 'openai-compatible',
    'llm.baseUrl': 'https://api.openai.com/v1',
    'llm.model': 'gpt-4o',
    'review.pace': 'relaxed',
    'review.dailyLimit': '40',
    'study.timer.goalMs': String(45 * 60_000),
    'shadow.record.enabled': '1',
    'shadow.record.maxBytes': String(500 * 1024 * 1024),
    'shadow.vad.enabled': '0',
  }

  const recordingBytes = [0, 1].map((i) => new Uint8Array(3_200 + i * 160).fill(17 + i))
  const recordings: RecordingRow[] = recordingBytes.map((bytes, i) => ({
    video_id: V20_VIDEO_ID,
    unit_index: i,
    file: `${V20_VIDEO_ID}/${i}.wav`,
    bytes: bytes.length,
    duration_ms: 1_000 + i * 50,
    start_ms: i * 5_000,
    end_ms: i * 5_000 + 4_000,
    text: `v20 recorded sentence ${i}`,
    seg_sig: 'v20sig',
    created_at: T0 + i,
  }))

  return {
    studyDays,
    settings,
    recordings,
    recordingBytes,
    vocabCount: CARDS.length + 1,
    reviewCount: REVIEW_PLAN.length,
    counts: { videos: 1, cues: 3, shadow_units: 3, punctuation: 1 },
  }
}

/**
 * 把 v2.0 库写进一个**还没启动过应用**的 userData 目录：`shadow.db` + `recordings/` 下的 WAV。
 * 目录里已有 shadow.db 就当场炸——这是在造"升级前"，叠在别的库上什么都证明不了。
 */
export function writeV20Library(userData: string, data: V20Data = buildV20Data()): void {
  const dbPath = join(userData, 'shadow.db')
  if (existsSync(dbPath)) throw new Error(`writeV20Library：${dbPath} 已经存在`)

  const db = new Database(dbPath)
  try {
    db.pragma('foreign_keys = ON')
    db.exec(V20_DDL)
    db.transaction(() => {
      const vid = Number(
        db
          .prepare(
            `INSERT INTO videos (video_id, url, title, duration_ms, caption_source, has_word_timings,
               punctuated, segment_sig, created_at, last_opened_at)
             VALUES (?, ?, ?, ?, 'auto', 1, 1, 'v6:old', ?, ?)`,
          )
          .run(V20_VIDEO_ID, `https://www.youtube.com/watch?v=${V20_VIDEO_ID}`, '[v2.0] 旧库里的视频', 600_000, T0, T0)
          .lastInsertRowid,
      )
      const lines = ['first line of the old video.', 'second line.', 'third line.']
      lines.forEach((text, i) => {
        db.prepare('INSERT INTO cues (video_id, idx, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?)').run(
          vid, i, text, i * 5_000, i * 5_000 + 4_000,
        )
        db.prepare('INSERT INTO shadow_units (video_id, idx, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?)').run(
          vid, i, text, i * 5_000, i * 5_000 + 4_000,
        )
      })
      db.prepare('INSERT INTO punctuation (video_id, source_hash, text, model, created_at) VALUES (?, ?, ?, ?, ?)').run(
        V20_VIDEO_ID, 'hash-v20', lines.join(' '), 'gpt-4o', T0,
      )

      const insertVocab = db.prepare(
        'INSERT INTO vocab_items (term, kind, video_id, context, card_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      const insertReview = db.prepare(
        `INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      CARDS.forEach((c, i) => {
        const createdAt = T0 - (10 - i) * DAY_MS
        const id = Number(
          insertVocab.run(c.term, c.kind, vid, c.context, JSON.stringify(oldCard(c.term, c.kind, c.context, createdAt)), createdAt)
            .lastInsertRowid,
        )
        const p = REVIEW_PLAN[i]
        insertReview.run(id, p.easiness, p.interval, p.reps, p.lapses, p.due, p.last)
      })
      const sAt = T0 - 5 * DAY_MS
      insertVocab.run(SENTENCE, 'sentence', vid, SENTENCE, JSON.stringify(oldSentenceCard(SENTENCE, sAt)), sAt)

      const insertDay = db.prepare('INSERT INTO study_days (day, ms, updated_at) VALUES (?, ?, ?)')
      for (const d of data.studyDays) insertDay.run(d.day, d.ms, d.updated_at)

      const putSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      for (const [k, v] of Object.entries(data.settings)) putSetting.run(k, v)

      const insertRec = db.prepare(
        `INSERT INTO recordings (video_id, unit_index, file, bytes, duration_ms, start_ms, end_ms, text, seg_sig, created_at)
         VALUES (@video_id, @unit_index, @file, @bytes, @duration_ms, @start_ms, @end_ms, @text, @seg_sig, @created_at)`,
      )
      for (const r of data.recordings) insertRec.run(r)
    })()
  } finally {
    db.close()
  }

  // 录音文件：和 recordings.ts 同一个布局（userData/recordings/<videoId>/<unitIndex>.wav）
  data.recordings.forEach((r, i) => {
    const path = join(userData, 'recordings', r.file)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, data.recordingBytes[i])
  })
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** 升级之后"该留的"那几样，读成和 V20Data 能直接比的形状 */
export function readKept(db: Database.Database, userData: string) {
  const settingsRows = db.prepare('SELECT key, value FROM settings ORDER BY key').all() as Array<{
    key: string
    value: string
  }>
  const recordings = db
    .prepare('SELECT * FROM recordings ORDER BY video_id, unit_index')
    .all() as RecordingRow[]
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
  return {
    studyDays: db.prepare('SELECT day, ms, updated_at FROM study_days ORDER BY day').all() as StudyDayRow[],
    settings: Object.fromEntries(settingsRows.map((r) => [r.key, r.value])) as Record<string, string>,
    recordings,
    /** 每个录音文件在不在、sha 是多少（不在就是 null） */
    recordingFiles: recordings.map((r) => {
      const path = join(userData, 'recordings', r.file)
      return existsSync(path) ? sha256(new Uint8Array(readFileSync(path))) : null
    }),
    vocabCount: count('vocab_items'),
    reviewCount: count('review_state'),
    counts: {
      videos: count('videos'),
      cues: count('cues'),
      shadow_units: count('shadow_units'),
      punctuation: count('punctuation'),
    },
  }
}

/** V20Data 里的学习记录按 day 排好，和 readKept 的 ORDER BY day 对齐 */
export const sortedDays = (data: V20Data): StudyDayRow[] =>
  [...data.studyDays].sort((a, b) => a.day.localeCompare(b.day))
