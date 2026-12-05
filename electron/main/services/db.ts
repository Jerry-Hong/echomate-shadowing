import Database from 'better-sqlite3'

/** 本地 SQLite 初始化与建表（TDD §5）。 */

export type Db = Database.Database

const SCHEMA = `
CREATE TABLE IF NOT EXISTS videos (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id         TEXT NOT NULL UNIQUE,
  url              TEXT NOT NULL,
  title            TEXT NOT NULL,
  duration_ms      INTEGER NOT NULL DEFAULT 0,
  raw_captions     TEXT,
  -- 'manual' = 人工字幕，'auto' = 自动字幕(ASR)
  caption_source   TEXT,
  -- 人工字幕通常只有整句时间，自动字幕反而带词级时间；断句精度看这个
  has_word_timings INTEGER NOT NULL DEFAULT 0,
  -- 这份字幕是否经过 LLM 标点还原。人工字幕本来就带标点，恒为 0
  punctuated       INTEGER NOT NULL DEFAULT 0,
  -- shadow_units 是用哪一组断句参数切出来的（见 shared/shadow-config.ts 的 shadowSignature）。
  -- NULL = M7 及更早的库，当时参数还不可调。缓存命中时拿它和当前参数比，
  -- 不一致就地重切——否则用户在设置页改完参数，回到老视频看到的还是旧单元。
  segment_sig      TEXT,
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cues (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id   INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  idx        INTEGER NOT NULL,
  text       TEXT NOT NULL,
  start_ms   INTEGER NOT NULL,
  end_ms     INTEGER NOT NULL,
  -- WordTiming[] 的 JSON；没有词级时间时为 NULL
  words_json TEXT,
  UNIQUE (video_id, idx)
);

CREATE INDEX IF NOT EXISTS idx_cues_video ON cues(video_id, idx);

CREATE TABLE IF NOT EXISTS shadow_units (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  idx      INTEGER NOT NULL,
  text     TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms   INTEGER NOT NULL,
  UNIQUE (video_id, idx)
);

-- 自动字幕(ASR)的标点还原结果。按视频缓存，同一个视频只补一次。
--
-- 刻意用 YouTube 的 video_id 字符串当主键，而不是 videos(id) 外键：
-- 重抓字幕会把 videos/cues 整体覆盖重写，标点缓存不该跟着一起没。
CREATE TABLE IF NOT EXISTS punctuation (
  video_id    TEXT PRIMARY KEY,
  -- 补标点所依据的那份 ASR 原文的哈希。视频被重新转写过时，
  -- 旧标点贴回新原文只会对不上，靠这个字段判定要重补。
  source_hash TEXT NOT NULL,
  text        TEXT NOT NULL,
  model       TEXT,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vocab_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  term       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('word', 'phrase', 'sentence')),
  video_id   INTEGER REFERENCES videos(id) ON DELETE SET NULL,
  context    TEXT,
  card_json  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS review_state (
  vocab_id         INTEGER PRIMARY KEY REFERENCES vocab_items(id) ON DELETE CASCADE,
  easiness         REAL NOT NULL DEFAULT 2.5,
  interval_days    INTEGER NOT NULL DEFAULT 0,
  repetitions      INTEGER NOT NULL DEFAULT 0,
  lapses           INTEGER NOT NULL DEFAULT 0,
  due_at           INTEGER NOT NULL,
  last_reviewed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_review_due ON review_state(due_at);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 每日学习时长（v2-M3 §5.4）。
--
-- 主键是**本地日期字符串** YYYY-MM-DD（见 shared/study-day.ts），不是时间戳：
-- 要查的永远是"今天学了多久"，而"今天"是按用户所在时区算的一个日历日，
-- 不是某个固定长度的区间（夏令时那两天是 23 / 25 小时）。
--
-- 存**毫秒**不存秒：计时中每 30 秒写一次增量，每次都取整到秒的话，
-- 不到一秒的余数会在每一次写库时被丢掉——一天几十次，攒起来是几十秒。
--
-- 刻意**不挂任何外键**：学习时长和看了哪个视频无关，删视频
-- （videos:remove）不该让它少一分钟。
CREATE TABLE IF NOT EXISTS study_days (
  day        TEXT PRIMARY KEY,
  ms         INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 跟读录音的索引（v2-M4 §6.4）。音频本身是 recordings/ 目录下的 WAV 文件，
-- 这张表只记"哪一句有录音、它长什么样"。
--
-- 主键是 (video_id, unit_index)，于是**每句只保留最新一次**（§6.4 的保留策略）
-- 就是 UPSERT 的自然结果，不需要任何"先删后插"的清理逻辑。
--
-- ⚠️ video_id 是 **YouTube 的 id 字符串**，刻意不挂 videos(id) 外键，
-- 和 punctuation 同一个理由（见上面那张表的注释）：重抓字幕会把 videos/cues
-- 整体覆盖重写，删掉再加回来还会换一个**新的** videos.id。挂外键的话，
-- 录音会被这些和录音本身毫无关系的操作带走或者对不上。
-- 代价是删视频时要**显式**删录音（videos.ts 的 removeVideos 负责，§4A.2）。
--
-- start_ms / end_ms / text / seg_sig 四列是"这条录音还算不算数"的全部依据
-- （§6.4 最后一条）：断句规则一变，句子编号就会错位，旧录音会对不上。
-- 存着录的时候那一句是什么样，才能判出"这条已失效"，而不是张冠李戴地
-- 把隔壁那句的录音播给用户听。
CREATE TABLE IF NOT EXISTS recordings (
  video_id    TEXT    NOT NULL,
  unit_index  INTEGER NOT NULL,
  -- 相对 recordings/ 的路径，形如 '<videoId>/<unitIndex>.wav'
  file        TEXT    NOT NULL,
  -- 文件字节数。占用由 SUM(bytes) 算，不必每次去走一遍文件系统
  bytes       INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  text        TEXT    NOT NULL,
  seg_sig     TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (video_id, unit_index)
);

-- AI 解词的缓存（v2.1-M3-2 §6.4）。一条讲解一行，**按"词"存、不按视频存**。
--
-- 主键 (key, kind)：key 是 lookupKey() + 词形还原折叠之后的归一化键
-- （见 shared/explain-key.ts），kind 并进主键是 2026-11-05 定的。
-- 理由里最要紧的一条：讲解的**形状**是按 kind 分叉的（M4 §7.1 两套骨架），
-- 句子骨架的讲解贴到"词组"的请求上**不报错、不留痕、界面上看不出来**。
-- 而三值不比两值贵——单词形永远不含空格、多词形永远含空格，word 和 phrase
-- 的桶天然撞不上；真正会撞的是 phrase ↔ sentence（"Let it go" / "Let it go."
-- 归一后同一个 key），那一对正是靠 kind 分开的。
-- ⚠️ 这段注释在模板字符串里，**不能出现反引号**（会把 SCHEMA 这个字符串截断）。
--
-- ⚠️ video_id 是 **YouTube 的 id 字符串、不挂外键**，和 punctuation / recordings
-- 同一个理由。video_title 要**单独存一份**：卡片上要显示"这段讲解来自视频《XXX》"，
-- 而那个视频可能已经被删掉了（视频库能删），只存 id 的话标题就没了。
-- 两列都可空：搜索框那条路（M2-4）没有视频上下文也能解词。
--
-- context 是生成时的那句原句（可空）：M4 的「在这个视频里」要用它，
-- M3-4 的「来自视频《XXX》中的这句」也要用它。
--
-- prompt_version 是**提示词骨架的版本**。查缓存时版本不一致按未命中处理、
-- 生成后覆盖（见 explain-service.ts 的 PROMPT_VERSION）。
-- 没有这一列的话，M4 换上真骨架之后，用户看到的还是 M3 占位 prompt 生成的旧讲解,
-- 而且**不报错**——表现是"换了新版讲解还是老样子"。
--
-- WITHOUT ROWID：这张表永远按主键查、从不按 rowid 取，省掉一层间接。
CREATE TABLE IF NOT EXISTS ai_explains (
  key            TEXT    NOT NULL,
  kind           TEXT    NOT NULL CHECK (kind IN ('word', 'phrase', 'sentence')),
  -- 发给模型的那个词（折叠了就是原型 go，不是用户查的 went）
  term           TEXT    NOT NULL,
  video_id       TEXT,
  video_title    TEXT,
  context        TEXT,
  provider       TEXT    NOT NULL,
  model          TEXT    NOT NULL,
  prompt_version INTEGER NOT NULL,
  text           TEXT    NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (key, kind)
) WITHOUT ROWID;
`

/**
 * 给已存在的表补列。CREATE TABLE IF NOT EXISTS 不会改动已有表，
 * 所以旧库需要单独补——否则"我这儿好好的"到别人机器上就崩。
 */
function ensureColumn(db: Db, table: string, column: string, ddl: string): void {
  const cols = db.pragma(`table_info(${table})`) as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
  }
}

export function openDb(filePath: string): Db {
  const db = new Database(filePath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA)

  ensureColumn(db, 'videos', 'caption_source', 'caption_source TEXT')
  ensureColumn(db, 'videos', 'has_word_timings', 'has_word_timings INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'videos', 'punctuated', 'punctuated INTEGER NOT NULL DEFAULT 0')
  // 刻意允许 NULL 而不给默认值：老库里那些单元确实"不知道是哪组参数切的"，
  // 假装它们是默认参数切的，会让第一次打开老视频时该重切的没重切。
  ensureColumn(db, 'videos', 'segment_sig', 'segment_sig TEXT')
  /**
   * R0：这一句由新讲话人开头（v2-M1）。默认 0，老库里的单元不受影响——
   * 它们本来就是 v5 规则切的，而 v5 的指纹和 v6 不同，
   * 第一次打开时会整体重切一遍，这一列自然就填上了。
   */
  ensureColumn(db, 'shadow_units', 'speaker_change', 'speaker_change INTEGER NOT NULL DEFAULT 0')
  /**
   * 最后一次打开这个视频的时间（v2-M2 视频库，§4A.3）。
   *
   * 刻意**可空、不给默认值**，理由同 segment_sig：老库里那些行确实
   * "不知道上次什么时候打开的"。填一个假默认值（比如 0 或 created_at）会让
   * 排序撒谎，而列表上只表现为"顺序怎么怪怪的"，看不出是数据被编的。
   * 读的那一侧用 COALESCE(last_opened_at, created_at) 兜底（见 videos.ts 的 listVideos）。
   */
  ensureColumn(db, 'videos', 'last_opened_at', 'last_opened_at INTEGER')
  /**
   * 生词本搜索用的那一团文本（v2.1-M3-5 §6.8）：词条 + 原句 + 词典中文释义 +
   * 讲解全文，拼法见 `shared/vocab-search.ts`。
   *
   * 刻意**可空、不给默认值**：老行确实"还没拼过"，而空串和"拼出来是空的"
   * 分不开。补完列之后要在启动时回填一次（`backfillSearchText`，只认
   * `search_text IS NULL`）——不回填的表现是**以前收藏的词全都搜不到**，
   * 而且界面上只显示"没有匹配"，看不出是数据没补。
   */
  ensureColumn(db, 'vocab_items', 'search_text', 'search_text TEXT')

  return db
}
