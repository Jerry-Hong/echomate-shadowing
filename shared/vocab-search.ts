import type { LookupCard } from './types'

/**
 * 生词本搜索用的那一团文本（v2.1-M3-5，TDD §6.8）。
 *
 * ## 为什么要存一份，而不是搜的时候现拼
 *
 * v2.1 把查词倒置成"词典优先、AI 按需"之后，收藏下来的卡片**里面什么都没有**：
 * `senses` / `expressions` 都是空的（词典内容可重新推导，刻意不存，
 * 见 `DictLookupResult` 的注释）。而老的 `matchesQuery` 正是拼这几个字段——
 * 于是 M2-3 之后收藏的词**按中文一个都搜不到**，不报错，只是搜了没有。
 *
 * 现拼也不行：中文释义要查词典，而搜索发生在**渲染进程**（输入框里每打一个字
 * 过一遍几百条），词典在主进程。每敲一个键发几百次 IPC 不是个方案。
 * 所以收藏时在主进程拼好一份存进 `vocab_items.search_text`。
 *
 * ## ⚠️⚠️ 改了这里的拼法，要把旧行清空重新回填
 *
 * 存下来的是**当时**拼出来的结果，不会自己更新。加了一种新内容（比如以后把
 * 「词形还原的原型」也拼进来）之后，老行里还是旧拼法的那一团——
 * 表现是"新收藏的搜得到、以前收藏的搜不到"，而且没有任何报错。
 * 做法：`UPDATE vocab_items SET search_text = NULL`，下次启动
 * `backfillSearchText` 会按新拼法全部补一遍（它只认 `search_text IS NULL`）。
 */

/** 查词典要的那一点点东西。真身是 `DictService.lookup`（结构匹配，不用 import 主进程） */
export interface VocabSearchDict {
  lookup(term: string): { entries: Array<{ translation: string }> }
}

/**
 * 拼出一条生词的可搜索文本。
 *
 * 四样东西，对应用户查生词本的四种记法：
 *   · **词条本身** —— 记得英文；
 *   · **原句** —— 只记得"在哪句话里见过"；
 *   · **词典中文释义** —— 想得起中文、想不起英文（最常见的那种，Xixi 2026-11-06 定）；
 *   · **讲解全文** —— 记得讲解里提过的某个说法。
 * 外加老卡片的 `senses` / `expressions` / 整句翻译：v2 存下来的那些卡片里
 * 真有内容，不拼的话老用户升级之后反而搜不到了。
 *
 * @param dictTranslations 词典给的中文释义。调用方负责查（主进程才有词典），
 *   查不到就给空数组——**词典里没有的词照样要能按词条和讲解搜到**。
 */
export function buildSearchText(card: LookupCard, dictTranslations: string[]): string {
  const parts = [
    card.term,
    card.context ?? '',
    ...dictTranslations,
    card.explain?.text ?? '',
    // 老卡片（v2 的 JSON 骨架）里这几样才有内容，新卡片一律是空的
    ...card.senses.flatMap((s) => [s.zh, s.example, s.exampleZh]),
    ...card.expressions.flatMap((x) => [x.text, x.zh]),
    card.sentence?.translation ?? '',
    card.sentence?.analysis ?? '',
    ...(card.sentence?.points ?? []).flatMap((p) => [p.text, p.zh]),
  ]

  /*
    ⚠️ 用换行连、不去重、**不转小写**。

    大小写归一留给比较那一侧（`matchesQuery` 两边都 toLowerCase）：
    存小写的话，这一列就没法用眼睛看了——而"为什么这个词搜不到"
    最快的查法就是把这一行打出来读一遍。
  */
  return parts
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .join('\n')
}

/** 用词典给一个词条查中文释义；词典不在 / 查不到都给空数组（不是错误） */
export function dictTranslationsOf(
  dict: VocabSearchDict | null | undefined,
  term: string,
): string[] {
  if (!dict) return []
  try {
    return dict
      .lookup(term)
      .entries.map((e) => e.translation.trim())
      .filter((s) => s !== '')
  } catch {
    /*
      查词典失败绝不该让收藏失败（和 ipc/lookup.ts 的 dict:lookup 同一条规矩）。
      代价是这一行按中文搜不到——比"这个词收藏不了"轻得多。
    */
    return []
  }
}
