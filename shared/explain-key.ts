import { kindLabel } from './kind-label'
import { lookupKey, normalizeApostrophes } from './lookup'
import type { AiExplainFolding, LookupKind } from './types'

/**
 * AI 讲解的缓存键 + 词形折叠（v2.1-M3-2，TDD §6.4）。
 *
 * ## 为什么是纯函数 + 注入解析器
 *
 * 折叠规则有五条，而**四条里有三条的错法都不报错**：
 * 把 `saw`（锯子）折到 `see` 上、把词组也折、指向多个原型时随便挑一个——
 * 表现都是"讲解讲的不是我查的那个词"，没有异常、没有日志。
 * 所以规则本身写成纯函数，词典从外面注入：既能用手搓的假表逐条验，
 * 又能换上真 `dict.db` 验端到端。（和 `dict-query.ts` 的 `DictTable` 同一个路子。）
 *
 * 放在 `shared/` 是因为**界面也要用**：「你查的是 went（go 的过去式）」那一行
 * 由渲染进程根据 `folded` 自己渲染（§6.4），它不能进缓存内容——
 * 不然从 `goes` 命中同一条时，那一行会说成"过去式"。
 */

/**
 * 一条还原关系：这个词形的原型是 `word`，关系键是 `kind`（p 过去式 / s 复数 …）。
 * 和 `dict-query.ts` 的 `LemmaRef` 是同一个形状——那边是主进程的词典层，
 * 这边是 shared（界面也要用），所以各留一份声明，但字段必须一致。
 */
export interface LemmaRef {
  word: string
  kind: string
}

/**
 * 折叠要问词典的两件事。实现见 `dict-service.ts`（底层就是 `dict.db`）。
 *
 * ⚠️ 两个方法都必须和**词典查询同一套大小写优先级**（§5.3d：原样命中优先于展开）。
 * 两套口径漂开才是真的坑：词典卡片说"saw = 锯子"，而讲解在讲 `see`。
 */
export interface LemmaResolver {
  /** 这个词形自己就是词条吗（原样 + 四种大小写） */
  isHeadword(form: string): boolean
  /** 这个词形的原型们。**只给在词典里真的有词条的**（同 `DictTable.lemmasOf` 的约定） */
  lemmas(form: string): LemmaRef[]
}

/**
 * 发生了折叠：用户查的是 `from`，讲解挂在原型 `to` 上，关系是 `kind`
 * （ECDICT 的原始变形键）。中文名 `kindLabel` **在这里就翻译好**，
 * 界面只读那一个字段——原始键到不了界面层，也就印不出来（见 AiExplainFolding）。
 *
 * 和 IPC 载荷用的是**同一个声明**（`AiExplainFolding`）：这东西要原样穿过
 * `lookup:ai:start` 的回话给界面用，两份声明迟早会漂开一个字段。
 */
export type Folding = AiExplainFolding

export interface ExplainKey {
  /** 入 `ai_explains` 的主键的前一半（后一半是 kind） */
  key: string
  kind: LookupKind
  /**
   * **发给模型的那个词**，也是入库 `term` 列的值。
   * 折叠了就是原型（`went` → 讲 `go`，§6.4 ④）。
   *
   * ⚠️ 没折叠时用的是**清理后的原样**，不是 `key`：`key` 把句末标点剥掉了
   * （`lookupKey` 的本职），而把一句话去掉句号再交给模型，是我们自己把信息弄丢。
   */
  term: string
  /** 没折叠就是 `null`。界面靠它渲染那一行关系说明，**不入库** */
  folded: Folding | null
}

/**
 * 算出这次解词该用哪个缓存键、该把哪个词发给模型。
 *
 * @param dict 没有词典（或不想折叠）就传 `null`/不传。
 *   ⚠️ **这是已知性质，不是 bug**（§6.4 规则 5）：词典不在时折叠不发生，
 *   `went` 和 `go` 各缓存一条，不报错，只是多花一次钱。
 */
export function explainKeyOf(
  rawTerm: string,
  kind: LookupKind,
  dict?: LemmaResolver | null,
): ExplainKey {
  // 撇号在这里就归一，和词典查询同一条（见 normalizeApostrophes 的注释）
  const term = normalizeApostrophes(rawTerm).replace(/\s+/g, ' ').trim()
  const key = lookupKey(term)
  const plain: ExplainKey = { key, kind, term, folded: null }

  // 规则 1：只有单词才折。词组和句子只走 lookupKey()——
  // 整句的"原型"是没有意义的，而把句子里的某个词当原型会讲错东西
  if (kind !== 'word') return plain
  if (!key) return plain
  // 规则 5：没有词典就不折
  if (!dict) return plain

  /*
    规则 2：自己就是词条 → 用自己。

    这一条就是 §5.3e 那 6,421 个高频同形词：`saw`（锯子）、`left`（左边）、
    `going`、`better` 自己都是词条。无条件折叠会把"锯子"的提问折到 `see`
    的缓存上——而且**不报错**，只是讲解讲的不是你问的那个词。

    ⚠️ 用 `key` 去问而不是 `term`：`key` 已经把两端标点剥干净了，
    而解析器自己会试四种大小写（和词典查询同一套），所以大小写不会丢。
  */
  if (dict.isHeadword(key)) return plain

  const lemmas = dedupeByWord(dict.lemmas(key))

  /*
    规则 3 / 4：**只指向一个原型**才折。

    指向多个（罕见）时不折叠：为"挑哪一个"引入一个会随词典版本变的选择，
    等于让缓存键变得不可预测——今天折到 A、换一版词典折到 B，
    于是同一个词莫名其妙多出一条缓存，没人看得出为什么。
  */
  if (lemmas.length !== 1) return plain

  const [ref] = lemmas
  const to = lookupKey(ref.word)
  // 原型归一后和自己一样（大小写差异之类）就没有折叠这件事可说
  if (!to || to === key) return plain

  return {
    key: to,
    kind,
    term: ref.word,
    folded: { from: key, to: ref.word, kind: ref.kind, kindLabel: kindLabel(ref.kind) },
  }
}

/**
 * 同一个原型只算一次。
 *
 * 为什么非要去重：`lemmasOf` 是按**四种大小写**各问一遍攒出来的
 * （见 `dict-query.ts` 的 `viaLemma`），同一个原型很容易回来两次。
 * 不去重的话 `lemmas.length !== 1` 会把**本该折叠**的词判成"指向多个原型"，
 * 表现是折叠时灵时不灵——取决于那个词有几种大小写写法命中了还原表。
 */
function dedupeByWord(refs: readonly LemmaRef[]): LemmaRef[] {
  const out: LemmaRef[] = []
  const seen = new Set<string>()
  for (const ref of refs) {
    const k = ref.word.toLowerCase()
    if (!ref.word || seen.has(k)) continue
    seen.add(k)
    out.push(ref)
  }
  return out
}
