import type { LookupKind } from '@shared/types'
import type { Db } from './db'

/**
 * `ai_explains` 的读写（v2.1-M3-2，TDD §6.4 / §6.5）。
 *
 * 只有存取，没有业务判断——"该不该调模型""取消了要不要写"都在
 * `explain-service.ts`。分开的理由是那些判断全都要单测，
 * 而这一层要的是真 SQLite（WITHOUT ROWID 的 UPSERT 行为假不出来）。
 */

export interface AiExplain {
  /** 归一化 + 折叠之后的键，见 shared/explain-key.ts */
  key: string
  kind: LookupKind
  /** 发给模型的那个词（折叠了就是原型） */
  term: string
  videoId: string | null
  /** 单独存一份：视频可能已经被删掉了 */
  videoTitle: string | null
  /** 生成时的那句原句 */
  context: string | null
  provider: string
  model: string
  promptVersion: number
  text: string
  createdAt: number
}

interface Row {
  key: string
  kind: string
  term: string
  video_id: string | null
  video_title: string | null
  context: string | null
  provider: string
  model: string
  prompt_version: number
  text: string
  created_at: number
}

function toExplain(row: Row): AiExplain {
  return {
    key: row.key,
    kind: row.kind as LookupKind,
    term: row.term,
    videoId: row.video_id,
    videoTitle: row.video_title,
    context: row.context,
    provider: row.provider,
    model: row.model,
    promptVersion: row.prompt_version,
    text: row.text,
    createdAt: row.created_at,
  }
}

/**
 * 取一条缓存。**版本不一致按未命中处理**（返回 `null`）。
 *
 * ⚠️ `promptVersion` 刻意**没有默认值**：给个默认值就等于允许调用方
 * 把版本比较整个跳过，而跳过之后的表现是"M4 换了新骨架、用户看到的还是
 * M3 的占位讲解"——不报错、不 loading、什么痕迹都没有。
 * 要的就是让"忘了传版本"在编译期就过不去。
 *
 * 旧行不删：下一次生成会 UPSERT 覆盖它（见 {@link putExplain}）。
 * 这里顺手删掉的话，一次失败的重新生成会把用户原本还能看的那篇也弄没了。
 */
export function getExplain(
  db: Db,
  key: string,
  kind: LookupKind,
  promptVersion: number,
): AiExplain | null {
  const row = db
    .prepare(
      'SELECT key, kind, term, video_id, video_title, context, provider, model, prompt_version, text, created_at FROM ai_explains WHERE key = ? AND kind = ?',
    )
    .get(key, kind) as Row | undefined

  if (!row) return null
  if (row.prompt_version !== promptVersion) return null
  return toExplain(row)
}

/**
 * 写一条缓存。同一个 `(key, kind)` 覆盖原行（UPSERT）。
 *
 * 「重新解词」走的就是这条：**库里仍然只有一行**，内容是新的。
 * 先删后插会在两条语句之间留一个"这个词没有讲解"的窗口，
 * 而且 created_at 的语义会从"第一次生成"变成"最后一次生成"——
 * 这里刻意让它跟着更新（卡片上显示的是"这篇讲解是什么时候生成的"）。
 */
export function putExplain(db: Db, row: AiExplain): void {
  db.prepare(
    `INSERT INTO ai_explains
       (key, kind, term, video_id, video_title, context, provider, model, prompt_version, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key, kind) DO UPDATE SET
       term           = excluded.term,
       video_id       = excluded.video_id,
       video_title    = excluded.video_title,
       context        = excluded.context,
       provider       = excluded.provider,
       model          = excluded.model,
       prompt_version = excluded.prompt_version,
       text           = excluded.text,
       created_at     = excluded.created_at`,
  ).run(
    row.key,
    row.kind,
    row.term,
    row.videoId,
    row.videoTitle,
    row.context,
    row.provider,
    row.model,
    row.promptVersion,
    row.text,
    row.createdAt,
  )
}

/**
 * 清空（设置页「清除全部 AI 解词记录」，§6.5）。返回清掉几行。
 *
 * ⚠️ **已经收藏进生词本的词，讲解不受影响**——因为收藏时讲解是
 * **拷**进 `vocab_items.card_json` 的，不是靠外键引用这张表（M3-5 落地）。
 * 靠引用的话，"清缓存"会把生词本掏空，而用户只会看到自己的生词本突然变空白。
 */
export function clearExplains(db: Db): number {
  return db.prepare('DELETE FROM ai_explains').run().changes
}

/** 有几条缓存。设置页要显示"共 N 条"，也是清除那条用例的阳性对照 */
export function countExplains(db: Db): number {
  const row = db.prepare('SELECT COUNT(*) n FROM ai_explains').get() as { n: number }
  return row.n
}
