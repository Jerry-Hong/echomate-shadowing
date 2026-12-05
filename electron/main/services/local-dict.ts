import Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  DICT_STEPS,
  lookupIn,
  type DictEntry,
  type DictHit,
  type DictStep,
  type DictTable,
  type LemmaRef,
} from './dict-query'

/**
 * 本地只读词典 `dict.db` 的定位与打开（v2.1-M2-2，TDD §5.2）。
 *
 * 查询规则本身在 `dict-query.ts`（纯函数）。这个文件只管两件事：
 * **文件在哪**、**怎么只读打开**。
 */

type Env = Record<string, string | undefined>

/**
 * `dict.db` 的候选路径，按优先级。
 *
 * ⚠️⚠️ **`resourcesPath` 必须作为参数传进来，不许在函数里读 `process.resourcesPath`。**
 *
 * 这是 M1 破坏验证第 ⑥ 条的教训（§2.4）：`process.resourcesPath` 在 dev 和单测里
 * 是 `undefined`，于是"候选写错了"这件事在源码层**一声不响**——
 * 当时故意把一个错的候选加回去，1004 条单测**全绿**，只有打包用例抓得到。
 * 做成参数之后，"候选的构成"这件事就能在单测里正面验了
 * （真实的 `resourcesPath` 对不对，仍然只有打包用例能证明，见 §5.1c 待本机执行 ②）。
 */
export function dictPathCandidates(
  opts: { resourcesPath?: string; cwd?: string; env?: Env } = {},
): string[] {
  const { resourcesPath, cwd = process.cwd(), env = process.env } = opts

  /*
    ⚠️ `SHADOW_DICT_PATH` 设了就是**唯一**候选，不是插在最前面。

    和 `YTDLP_PATH` 那个"插在最前面"的逃生口不一样，这是故意的：
    仓库里 `resources/dict/dict.db` **真的存在**（它是入库的产物），
    所以"插在最前面"的话，指向一个不存在的文件根本模拟不出"词典不在"
    —— 会一路落到仓库里那份上，于是那条路永远验不到。
    这和 ytdlp 那边给 `ytDlpCandidates` 传 cwd 的理由是同一个（见 ytdlp.ts 的注释）。
  */
  const override = env.SHADOW_DICT_PATH
  if (typeof override === 'string' && override.length > 0) return [override]

  return [
    // 打包版：electron-builder.yml 的 extraResources 把 resources/dict 放到这儿。
    // 它不能进 asar —— better-sqlite3 要一个真实的文件路径（§5.2）
    resourcesPath ? join(resourcesPath, 'dict', 'dict.db') : undefined,
    // 开发期：仓库里那份（入库的产物）
    join(cwd, 'resources', 'dict', 'dict.db'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0)
}

export function findDictPath(opts: { resourcesPath?: string; cwd?: string; env?: Env } = {}): string | null {
  for (const p of dictPathCandidates(opts)) {
    if (existsSync(p)) return p
  }
  return null
}

/**
 * 只读打开的 `dict.db`。
 *
 * 为什么是 `readonly: true`：它是**可替换的只读资源**，不是用户数据（§5.2）。
 * 只读打开顺带挡住一类事故——打包版里这个文件在 `.app` 内部，
 * 任何写入尝试都会失败，而失败点越早越好查。
 */
export class LocalDict implements DictTable {
  private readonly db: Database.Database
  private readonly entryStmt: Database.Statement
  private readonly lemmaStmt: Database.Statement

  constructor(readonly path: string) {
    this.db = new Database(path, { readonly: true, fileMustExist: true })
    this.entryStmt = this.db.prepare('SELECT word, phonetic, translation FROM entries WHERE word = ?')
    /*
      join entries：只给**有释义**的原型。还原表 61,086 行里有 21,305 行的原型
      在 ② 档里没有词条（2026-11-03 实测）。

      ⚠️ 这是**省查询**，不是正确性：`viaLemma` 拿到原型还会再 `entry()` 问一遍。
      破坏验证 ③ 去掉这个 JOIN，41 条用例全绿——那是对的。
      别因为注释从前写着"必须"就以为它是最后一道防线（它曾经那么写，是错的）。
    */
    this.lemmaStmt = this.db.prepare(
      'SELECT l.word, l.kind FROM lemma l JOIN entries e ON e.word = l.word WHERE l.form = ?',
    )
  }

  entry(word: string): DictEntry | null {
    return (this.entryStmt.get(word) as DictEntry | undefined) ?? null
  }

  lemmasOf(form: string): LemmaRef[] {
    return this.lemmaStmt.all(form) as LemmaRef[]
  }

  /** 库自带的元数据（来源、钉住的 commit、条数、建它的脚本哈希） */
  meta(): Record<string, string> {
    return Object.fromEntries(
      (this.db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map(
        (r) => [r.key, r.value],
      ),
    )
  }

  lookup(term: string, steps: readonly DictStep[] = DICT_STEPS): DictHit | null {
    return lookupIn(this, term, steps)
  }

  close(): void {
    this.db.close()
  }
}

/**
 * 打开本地词典；**找不到返回 `null`，不抛**。
 *
 * 和 yt-dlp 那条一样的理由（§4.1）：抛异常的语义是"装坏了"，而上层要能
 * 区分"词典不在"和"词典在但这个词查不到"——前者该在自检里显示成一条
 * 可操作的提示，后者是 §5.3a 那条正常的下一步。
 * 混成一个异常的表现是**整张卡片失败**，而其实 AI 解词那条路完全能走。
 */
export function openLocalDict(
  opts: { resourcesPath?: string; cwd?: string; env?: Env } = {},
): LocalDict | null {
  const path = findDictPath(opts)
  if (!path) return null
  try {
    return new LocalDict(path)
  } catch {
    // 文件在但打不开（截断、权限、不是 sqlite）。同样不该让查词整条路挂掉
    return null
  }
}
