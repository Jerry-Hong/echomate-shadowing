import { RECENT_VOCAB_COUNT } from '@shared/explain-context'
import { lookupKey } from '@shared/lookup'
import type {
  LookupCard,
  LookupKind,
  SavedExplain,
  VocabCleanupMode,
  VocabCountView,
  VocabEntry,
} from '@shared/types'
import {
  CLEANUP_KEEP_RECENT,
  CLEANUP_PROMPT_AT,
  MASTERED_INTERVAL_DAYS,
  shouldPromptCleanup,
} from '@shared/vocab-cleanup'
import { buildSearchText, dictTranslationsOf, type VocabSearchDict } from '@shared/vocab-search'
import type { Db } from './db'
import { clearCleanupNoticeAt, readCleanupNoticeAt, writeCleanupNoticeAt } from './settings'
import { initialReviewState } from './srs'

/** 生词本读写（vocab_items + review_state）。 */

interface Row {
  id: number
  term: string
  kind: string
  card_json: string
  search_text: string | null
  created_at: number
}

function toEntry(row: Row): VocabEntry {
  return {
    id: row.id,
    term: row.term,
    kind: row.kind as LookupKind,
    card: JSON.parse(row.card_json) as LookupCard,
    searchText: row.search_text,
    createdAt: row.created_at,
  }
}

const COLUMNS = 'id, term, kind, card_json, search_text, created_at'

/** 按 videoId 找到 videos 表的自增主键；没抓过这个视频就返回 null */
function videoRowId(db: Db, videoId: string | null): number | null {
  if (!videoId) return null
  const row = db.prepare('SELECT id FROM videos WHERE video_id = ?').get(videoId) as
    | { id: number }
    | undefined
  return row?.id ?? null
}

/** 这张卡的可搜索文本（词典释义由主进程这一侧查，见 shared/vocab-search.ts） */
function searchTextOf(card: LookupCard, dict?: VocabSearchDict | null): string {
  return buildSearchText(card, dictTranslationsOf(dict, card.term))
}

/**
 * 收藏一张卡片。同一个 term+kind 已收藏过就更新它，不再插一条——
 * 否则反复查同一个词会把生词本刷满重复项。
 *
 * @param dict 拼 `search_text` 要用的词典（v2.1-M3-5）。不给的话这一行里
 *   **没有中文释义**，表现是"这个词按中文搜不到"，不报错——
 *   所以真实调用方（ipc/lookup.ts）必须传，单测里不关心搜索时才省略。
 */
export function saveVocab(
  db: Db,
  card: LookupCard,
  now: number,
  dict?: VocabSearchDict | null,
): VocabEntry {
  const existing = findVocabByTerm(db, card.term)
  const json = JSON.stringify(card)
  const vid = videoRowId(db, card.videoId)
  const searchText = searchTextOf(card, dict)

  const tx = db.transaction((): number => {
    if (existing) {
      // kind 也要跟着更新：同一段文字重查后可能被判成另一种（词组 ↔ 句子）
      db.prepare(
        'UPDATE vocab_items SET kind = ?, card_json = ?, context = ?, video_id = ?, search_text = ? WHERE id = ?',
      ).run(card.kind, json, card.context, vid, searchText, existing.id)
      return existing.id
    }

    const info = db
      .prepare(
        'INSERT INTO vocab_items (term, kind, video_id, context, card_json, search_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(card.term, card.kind, vid, card.context, json, searchText, now)
    const id = Number(info.lastInsertRowid)

    // 收藏即进入复习队列（SM-2）。不在这儿建的话，M7 还得再扫一遍补状态。
    const s = initialReviewState(now)
    db.prepare(
      'INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, s.easiness, s.intervalDays, s.repetitions, s.lapses, s.dueAt, s.lastReviewedAt)

    return id
  })

  const id = tx()
  return {
    id,
    term: card.term,
    kind: card.kind,
    card,
    searchText,
    createdAt: existing?.createdAt ?? now,
  }
}

/**
 * 把一篇**新生成的**讲解同步到生词本里已有的那一条（v2.1-M3-5，Xixi 2026-11-06 定）。
 *
 * ## 为什么要自动同步
 *
 * 「重新解词」是用户**主动**点的，意思就是"我要新的那一篇"。而那个词可能
 * 早就收藏过了，生词本里存着旧快照。不同步的表现是：用户重新解词、读到了新的，
 * 复习时看到的还是旧的——两边不一致，而且没有任何提示。
 *
 * ## 三条红线
 *
 * | 规矩 | 错了会怎样 |
 * |---|---|
 * | **一个字都不碰 `review_state`** | 补一篇讲解把复习进度清零：攒了三个月的间隔回到第一天，不报错 |
 * | 生词本里**没有**这个词 → 什么都不做 | 随手解个词就往生词本里插一条，用户没收藏过却出现在复习队列里 |
 * | 用**用户查的那个词**去找，不是折叠后的原型 | 见下面 `term` 那段 ⚠️⚠️ |
 *
 * 不碰 `review_state` 是**结构上**保证的：这里只 UPDATE `vocab_items` 的两列，
 * 既不走 `saveVocab` 的 INSERT 分支，也不碰那张表。
 *
 * @param term ⚠️⚠️ **用户查的那个词形**（`went`），不是折叠后的原型（`go`）。
 *   生词本里存的是用户收藏时选中的那一段，而缓存那一行的 `term` 是原型——
 *   拿原型来找的表现是"收藏过 went、重新解词之后生词本里还是旧的"，
 *   `findVocabByTerm` 返回 null，这个函数安安静静地什么都不做（§6.4 的折叠规则）。
 * @returns 真的更新了那一条就是 true；生词本里没有这个词是 false（正常情况）。
 */
export function syncVocabExplain(
  db: Db,
  opts: { term: string; explain: SavedExplain; dict?: VocabSearchDict | null },
): boolean {
  const existing = findVocabByTerm(db, opts.term)
  if (!existing) return false

  const card: LookupCard = { ...existing.card, explain: opts.explain }
  db.prepare('UPDATE vocab_items SET card_json = ?, search_text = ? WHERE id = ?').run(
    JSON.stringify(card),
    // ⚠️ search_text 要跟着重算：讲解全文是它的一部分，不重算的表现是
    // "按新讲解里的说法搜不到，按旧讲解里的反而搜得到"
    searchTextOf(card, opts.dict),
    existing.id,
  )
  return true
}

/**
 * 给还没有 `search_text` 的老行补上（v2.1-M3-5）。**启动时跑一次。**
 *
 * ## 为什么必须有这一步
 *
 * `ensureColumn` 只是把列补出来，老行的值是 NULL。搜索那一侧对 NULL 会
 * 退回老的拼 haystack 逻辑（`matchesQuery`），而 v2.1 的卡片里 `senses` 是空的
 * ——于是**升级之前收藏的词按中文一个都搜不到**，界面上只显示"没有匹配"。
 *
 * ## 代价和边界
 *
 * 只认 `search_text IS NULL`，所以：
 *   · 空库 / 已经补过的库 = 一条 SELECT 的代价，可以每次启动都跑；
 *   · 幂等，跑两遍结果一样；
 *   · 改了 `buildSearchText` 的拼法之后**不会**自动重补（见那边的 ⚠️⚠️）。
 *
 * ⚠️ 一行坏了不能把整批带崩：`card_json` 可能是老版本留下的怪东西
 * （v2 早期甚至存过 `'{}'`）。所以逐行 try，坏的那行跳过并记一笔——
 * 整批抛出去的表现是**应用起不来**，而起因只是某一条生词的 JSON 有问题。
 */
export function backfillSearchText(db: Db, dict?: VocabSearchDict | null): number {
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM vocab_items WHERE search_text IS NULL`)
    .all() as Row[]
  if (rows.length === 0) return 0

  const update = db.prepare('UPDATE vocab_items SET search_text = ? WHERE id = ?')
  let filled = 0

  const tx = db.transaction(() => {
    for (const row of rows) {
      try {
        const card = JSON.parse(row.card_json) as LookupCard
        // 老库里真的有 card_json = '{}' 的行（见 db.test.ts 的老库用例）：
        // 那种卡片连 term 都没有，拼出来是空的，至少要能按词条搜到
        const term = card.term || row.term
        const text = buildSearchText(
          { ...card, term, senses: card.senses ?? [], expressions: card.expressions ?? [] },
          dictTranslationsOf(dict, term),
        )
        update.run(text, row.id)
        filled += 1
      } catch (e) {
        console.warn(`[vocab] 回填 search_text 跳过第 ${row.id} 条：`, e)
      }
    }
  })
  tx()

  return filled
}

/**
 * 按文本找生词本里的一条。
 *
 * **刻意不按 kind 过滤。** kind 是从选中文本推断出来的，不是用户的意图：
 * 同一段文字少框一个句号，"I never graduated from college." 会被判成句子、
 * 去掉句号就变成词组，于是落进两个桶、查不到自己收藏过的卡片。
 * 判断"是不是同一个词条"只看文本本身。
 *
 * 万一真的存错了类型，卡片上有「重新查」可以绕开本地库重查。
 */
export function findVocabByTerm(db: Db, term: string): VocabEntry | null {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM vocab_items`).all() as Row[]

  // 存的是原样，比对走 lookupKey：大小写、空白、两端标点都不算数
  const target = lookupKey(term)
  const row = rows.find((r) => lookupKey(r.term) === target)
  return row ? toEntry(row) : null
}

export function listVocab(db: Db, limit = 200): VocabEntry[] {
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM vocab_items ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(limit) as Row[]
  return rows.map(toEntry)
}

/**
 * 解词时附上的「最近收藏的词」（v2.1-M4-6，TDD §7.3）。
 *
 *   · 按收藏时间倒序（最新的在前），最多 `RECENT_VOCAB_COUNT` 条，只给词条本身；
 *   · **只取单词和词组，不取句子**（Xixi 2026-11-24 定）：生词本里一句就是几十个词，
 *     20 句就是上千 token——正是 §7.3 担心的"挤掉上下文、更贵"，拿整句来"对照"意义也不大；
 *   · `exclude` 里的不要（用户查的原样 went + 折叠后的原型 go，Xixi 同意只排这两个：
 *     之前收藏过 went、现在查 goes，"你之前查过 went"反而是有用的联系）；
 *   · 比较走 `lookupKey`（大小写、空白、两端标点都不算差别）；同一个词收藏过两次只算一条。
 *
 * ⚠️ 多取一些再在内存里筛：排除和去重都可能吃掉几条，只取 20 条的话会凑不满。
 */
export function recentVocabTerms(db: Db, exclude: readonly string[] = []): string[] {
  const skip = new Set(exclude.map(lookupKey))
  const rows = db
    .prepare(
      `SELECT term FROM vocab_items WHERE kind IN ('word', 'phrase')
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(RECENT_VOCAB_COUNT * 3) as Array<{ term: string }>

  const out: string[] = []
  const seen = new Set<string>()
  for (const { term } of rows) {
    const key = lookupKey(term)
    if (!key || skip.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push(term.trim())
    if (out.length === RECENT_VOCAB_COUNT) break
  }
  return out
}

export function removeVocab(db: Db, id: number): void {
  const tx = db.transaction(() => {
    // review_state 有 ON DELETE CASCADE，会一起删
    db.prepare('DELETE FROM vocab_items WHERE id = ?').run(id)
    // 手动删到 1,000 以下，「稍后再说」那次记录就作废（v2.1-M5-3，§8.2）
    dropStaleCleanupNotice(db)
  })
  tx()
}

// ---------------------------------------------------------------------------
// v2.1-M5-3 1,000 条清理（TDD §8.2）
// ---------------------------------------------------------------------------

export function countVocab(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n
}

/**
 * 「稍后再说」记下的条数，在条数**掉回 1,000 以下**时作废（2026-11-28 Xixi 定）。
 *
 * 不作废的表现：1,000 条时点了稍后 → 手动删到 500 → 再攒回 1,000 时**不提醒**，
 * 要到 1,100 才提醒——而用户早就不记得自己点过"稍后"了。
 *
 * ⚠️ 只能在**删除路径**上做：`shouldPromptCleanup` 只看得到当下的条数，看不出中间掉下去过。
 * 条数只会因为删除而变少，所以挂在 `removeVocab` 和三种清理上就覆盖了全部入口
 * （删视频是 `ON DELETE SET NULL`，不删生词）。要在调用方的事务里调用。
 */
function dropStaleCleanupNotice(db: Db): void {
  if (countVocab(db) < CLEANUP_PROMPT_AT) clearCleanupNoticeAt(db)
}

type DeleteMode = Exclude<VocabCleanupMode, 'later'>

/**
 * 每种清理要删哪些行的 WHERE。**预估（`wouldRemove`）和真删用的是同一句**，
 * 两边各写一份的话，确认框上的「将删除 N 条」迟早和实际删掉的对不上。
 */
const TARGET: Record<DeleteMode, { where: string; params: unknown[] }> = {
  // 留下按收藏时间最新的 300 条（created_at 倒序、同时间 id 倒序，和生词本列表同一个顺序）
  'keep-recent': {
    where: 'id NOT IN (SELECT id FROM vocab_items ORDER BY created_at DESC, id DESC LIMIT ?)',
    params: [CLEANUP_KEEP_RECENT],
  },
  // 已掌握 = interval_days > 60。没有复习状态行的卡不在子查询里，自然算"没掌握"、留下
  mastered: {
    where: 'id IN (SELECT vocab_id FROM review_state WHERE interval_days > ?)',
    params: [MASTERED_INTERVAL_DAYS],
  },
  all: { where: '1 = 1', params: [] },
}

function countTarget(db: Db, mode: DeleteMode): number {
  const t = TARGET[mode]
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM vocab_items WHERE ${t.where}`).get(...t.params) as {
      n: number
    }
  ).n
}

/** `vocab:count` 的回话：条数、要不要提示、三种清理各会删几条 */
export function vocabCountView(db: Db): VocabCountView {
  const total = countVocab(db)
  return {
    total,
    shouldPrompt: shouldPromptCleanup(total, readCleanupNoticeAt(db)),
    wouldRemove: {
      keepRecent: countTarget(db, 'keep-recent'),
      mastered: countTarget(db, 'mastered'),
      all: countTarget(db, 'all'),
    },
  }
}

/**
 * 执行一种清理。**不可恢复、不做备份**（§8.2，弹窗里要写明）。
 *
 * | mode | 做什么 |
 * |---|---|
 * | `keep-recent` / `mastered` / `all` | 一个 IMMEDIATE 事务里：先删 `review_state`、再删 `vocab_items`，然后处理「稍后」记录 |
 * | `later` | **一行不删**，只把当前条数写进 `vocab.cleanupNoticeAt` |
 *
 * ⚠️ `review_state` 写**显式的 DELETE**，不只靠外键级联：级联要求这条连接开着
 * `foreign_keys`，关着的时候（老版本、手工打开的连接）只删 vocab_items 会留下一堆孤儿复习进度。
 *
 * ⚠️ 要删哪些行**先取成一份 id 清单**，两张表都按这份清单删，不能两句各套一遍 WHERE：
 * `mastered` 的 WHERE 是按 review_state 选的、`keep-recent` 的是按 vocab_items 排的，
 * 哪张表先删，另一句的 WHERE 就选不到了（M5-3 第一版先删 review_state，「清除已掌握的」删了 0 条）。
 *
 * ⚠️ `ai_explains` / `study_days` / 其余 settings **一律不动**。
 *
 * 「清除已掌握的」之后还剩 ≥ 1,000 条（2026-11-28 Xixi 定 (a)）：按「稍后再说」记下剩余条数，
 * 再多 100 条才提醒——否则清完下一次查词马上又弹。另外两种清完必然 < 1,000，记录作废。
 */
export function cleanupVocab(
  db: Db,
  mode: VocabCleanupMode,
): { removed: number; total: number } {
  if (mode === 'later') {
    const total = countVocab(db)
    writeCleanupNoticeAt(db, total)
    return { removed: 0, total }
  }

  const t = TARGET[mode]
  const tx = db.transaction((): { removed: number; total: number } => {
    // 先定下要删哪些 id，再按 id 删两张表（原因见函数注释的第二个 ⚠️）
    const ids = JSON.stringify(
      (db.prepare(`SELECT id FROM vocab_items WHERE ${t.where}`).all(...t.params) as Array<{
        id: number
      }>).map((r) => r.id),
    )
    db.prepare('DELETE FROM review_state WHERE vocab_id IN (SELECT value FROM json_each(?))').run(ids)
    const removed = db
      .prepare('DELETE FROM vocab_items WHERE id IN (SELECT value FROM json_each(?))')
      .run(ids).changes

    const total = countVocab(db)
    if (mode === 'mastered' && total >= CLEANUP_PROMPT_AT) writeCleanupNoticeAt(db, total)
    else dropStaleCleanupNotice(db)
    return { removed, total }
  })
  return tx.immediate()
}
