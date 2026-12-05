import type { Db } from './db'

/**
 * 升级到 2.1 时清掉旧生词本（v2.1-M5 §8.3，PRD §9.3）。
 *
 * ## 清什么、留什么
 *
 * - **清**：`vocab_items`（旧格式卡片）+ `review_state`（它们的复习进度）。
 *   旧卡片是 v2.0 "LLM 一次性输出"的形状，和 2.1 的"词典 + 按需讲解"对不上；
 *   PRD 定的是**直接清、不做迁移、不做备份**。
 * - **留**：`study_days`、`settings`（含目标和各项配置）、`recordings`（表和磁盘文件）、
 *   `videos` / `cues` / `shadow_units` / `punctuation`、`ai_explains`。
 *   这里**只写两条 DELETE**，别的表一个字都不碰——要证明的"该留的一个没少"
 *   由 tests/unit/migrate-v21.test.ts 和 tests/e2e/upgrade.spec.ts 逐行比对。
 *
 * ## 只执行一次
 *
 * 靠 settings 键 `migration.v21.purged`。读标记、删两张表、写标记在**同一个事务**里：
 * 中途出错整体回滚、标记没写，下次启动重来——不会出现"数据删了一半、标记却已经写上"。
 * 用户降级到 2.0 再升回来，2.0 不认识这个键、不会删它，所以**不会清第二次**
 * （降级期间收藏的旧格式卡片会留下来，所以 CardBody 的旧格式分支还留着，BACKLOG #68）。
 *
 * 新装的空库也走一遍：删 0 行、写上标记。标记的意思是"这个库已经被 2.1 打开过"。
 *
 * ## ⚠️ 为什么不放进 openDb()
 *
 * `scripts/seed-dev-db.ts`（`npm run dev:tmp` 的种子）是**先 `openDb()` 建表、再插旧格式卡片**的，
 * 测试 fixtures 里种录音也走 `openDb()`。清库要是在 openDb 里，种子那次 openDb 就会把标记写上，
 * 应用启动时一张旧卡都不清——dev:tmp 再也看不到清库，而用例照样绿。
 * 所以它由 `electron/main/index.ts` 在开库之后**单独调用**。
 */

export const PURGED_KEY = 'migration.v21.purged'

export interface PurgeResult {
  /** false = 标记早已置位，这次什么都没做 */
  ran: boolean
  /** 删掉的旧卡片条数 */
  vocab: number
  /** 删掉的复习进度条数（含可能存在的孤儿行） */
  review: number
}

/** 布尔约定沿用 settings 的写法：'1' / 'true' 都算置位（v1 TDD §4 `Boolean('false')` 那个坑） */
function isSet(value: string | undefined): boolean {
  return value === '1' || value === 'true'
}

export function purgeLegacyVocabOnce(db: Db): PurgeResult {
  const run = db.transaction((): PurgeResult => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(PURGED_KEY) as
      | { value: string }
      | undefined
    if (isSet(row?.value)) return { ran: false, vocab: 0, review: 0 }

    /*
      review_state 写**显式的一条 DELETE**，不只靠 vocab_items 的 ON DELETE CASCADE：
      级联要求这条连接开着 foreign_keys，而老版本某段时间写进去的孤儿行（vocab_id 已经不存在）
      级联根本够不着——留着的话"复习进度清空"这句话就不成立。
    */
    const review = db.prepare('DELETE FROM review_state').run().changes
    const vocab = db.prepare('DELETE FROM vocab_items').run().changes
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(PURGED_KEY, '1')

    return { ran: true, vocab, review }
  })
  // IMMEDIATE：一开始就拿写锁，读标记和写标记之间不会被别的连接插进来
  return run.immediate()
}
