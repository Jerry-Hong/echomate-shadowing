/**
 * 本地词典的查询路径（v2.1-M2-2，TDD §5.3 / §5.3b）。
 *
 * ## 这个文件为什么不碰数据库
 *
 * 查询路径是**五步有顺序的规则**，而规则出错的表现是"覆盖率低了几个点"——
 * 一个没人盯着就看不出来的数字。所以路径本身写成纯函数，数据来源由
 * `DictTable` 注入：既能用手搓的假表逐条验规则，又能换上真 `dict.db` 验端到端。
 *
 * §5.3b 要求"每一步都有关掉它就变红的阳性对照"，`steps` 参数就是那个开关。
 * 它不是只给测试用的后门：**没有这个开关，"这一步在干活"就只能靠相信**
 * （记忆点：替身不发真实请求，请求形状验不到——同理，没人正面验过的那一步，
 * 删了也不会红）。
 */
import { normalizeApostrophes } from '@shared/lookup'

export interface DictEntry {
  word: string
  phonetic: string
  translation: string
}

/**
 * 查询路径的四步，按顺序。
 *
 * ## ⚠️ 为什么不是五步：「按词组查」这一步**不存在**
 *
 * §5.3 原本写的是"仍不中则按词组查"，M2-2 实现时发现它是**死代码**：
 * ② 档里含空格的词条**一共只有 6 个**（`account for` / `bring about` /
 * `ice cream` / `in spite of` / `per capita` / `space shuttle`），
 * 而它们全部能被第 ① ② 步直接命中——"整串拿去查"和"原样 + 四种大小写"
 * 是同一件事，多词选中不需要任何特殊处理（`Ice Cream` 靠全小写那一级就中了）。
 *
 * 所以这里只有四步。多词选中照样走 ① ②，查不到就是 `null`，
 * 由界面给 AI 解词入口——这也正是 §5.3a 定的"词组的主路径是 AI"。
 * 实测过的数字：`pick up` / `a lot of` 都查不到（② 档的筛法排除多词条目）。
 */
export type DictStep = 'exact' | 'case' | 'lemma' | 'abbrev'

export const DICT_STEPS: readonly DictStep[] = ['exact', 'case', 'lemma', 'abbrev']

/** 一条还原关系：这个词形的原型是 `word`，关系是 `kind`（p 过去式 / s 复数 …） */
export interface LemmaRef {
  word: string
  /** ECDICT 的变形键。空字符串 = 没有类型信息 */
  kind: string
}

export interface DictTable {
  /** 一个词的词条，没有返回 null */
  entry(word: string): DictEntry | null
  /**
   * 一个词形的所有原型。**约定：只给在 `entries` 里有词条的原型。**
   *
   * 2026-11-03 实测：还原表 61,086 行里只有 39,781 行的原型在 ② 档里有释义，
   * 剩下 21,305 行指向本档没收的词。
   *
   * ⚠️ 但这条约定**不是正确性的最后一道防线**：`viaLemma` 拿到原型之后
   * 照样会去 `entry()` 问一遍，问不到就不算命中。破坏验证 ③ 把 SQL 里的
   * `JOIN entries` 去掉，41 条用例**全绿**——而那是对的，不是漏。
   * 所以这条约定的作用是**省掉两万多次白跑的查询**，以及让
   * `lemmasOf` 的返回值单独看也有意义；"空卡片"那个后果由 `viaLemma` 挡着。
   */
  lemmasOf(form: string): LemmaRef[]
}

export interface DictHit {
  /** 命中在哪一步 */
  step: DictStep
  /** 用户选的原词，原样 */
  term: string
  /** 真正在库里查到的那些词。还原可能给多个原型；展开式有几个词就有几个 */
  words: string[]
  /** 和 `words` 一一对应 */
  entries: DictEntry[]
  /** 只有 `abbrev` 这一步有：展开后的完整写法，比如 gonna → going to */
  expandedTo?: string
  /** 只有 `abbrev` 这一步有：手写的那一句中文说明（见 ABBREVIATIONS） */
  expandedNote?: string
  /**
   * 「它也可能是某个词的变形」（v2.1-M2-4，TDD §5.3e）。
   *
   * ⚠️ **只在原样 / 大小写命中之后才有。** `saw` 本身是词条（锯子），
   * 第 ① 步就命中并返回了，词形还原那一步**根本走不到**——于是
   * `saw` 是 `see` 的过去式这件事整个丢掉，卡片只给"锯子"。
   * 2026-11-04 实测这类词形有 **6,421 个**（占词条总数 10.5%），
   * 而且全是高频词：saw / left / found / rose / means / lay / fell / wound / bore。
   *
   * 词形还原自己命中时为空数组：那时 `entries` 里装的已经是原型的词条了，
   * 再给一遍就是重复。
   */
  also: AlsoRef[]
}

export interface AlsoRef {
  /** 原型 */
  word: string
  /** 变形类型的原始键；界面负责翻译成中文，未知键落到"变形" */
  kind: string
  /** 原型自己的词条 —— 这才是这一块的价值所在（词典只说关系，不说原型什么意思） */
  entry: DictEntry
}

/** 多词选中（词组 / 句子）。没有单独的查询步骤，但调用方常要判断，所以导出 */
export function isMultiWord(term: string): boolean {
  return normalizeApostrophes(term).trim().includes(' ')
}

/**
 * 弯撇号归一。**定义和那段长注释挪到了 `@shared/lookup`**（v2.1-M3-2）：
 * AI 讲解的缓存键也要走同一条规则，两边各写一份正则迟早会漂开。
 * 这里原样 re-export，`./dict-query` 这个 import 路径不变。
 */
export { normalizeApostrophes }

/**
 * 一个词要试的四种大小写：原样 → 全小写 → 首字母大写 → 全大写（§5.3 的顺序）。
 *
 * 这一步**不是可选的优化**：spike 实测它是覆盖率涨得最多的一级
 * （全量档 89.5% → 99.4% 词次，§5.1a）。语料里句首词是大写的，
 * 而 ECDICT 的专名也按大写存，只按原样查会白丢十个点。
 *
 * 去重后返回，所以 `go` 只会得到 3 个候选、`HTTP` 只会得到 2 个——
 * 调用方拿第几个命中来区分 `exact` 和 `case`，所以**原样那个必须排第一**。
 */
export function caseVariants(word: string): string[] {
  const lower = word.toLowerCase()
  return [...new Set([word, lower, lower.charAt(0).toUpperCase() + lower.slice(1), word.toUpperCase()])]
}

/**
 * 口语缩写展开表（§5.3 第四步）。
 *
 * ## 这张表里只放「词典查不到」的词
 *
 * 2026-11-03 Xixi 定的口径。ECDICT 自己收了一部分口语缩写
 * （`outta` 的释义就写着"out of 的简写体"，`kinda`/`sorta`/`ain't`/`y'all` 都有），
 * 那些**不许放进来**：放了就得让展开优先于原样命中，而一旦展开优先，
 * 就要为每个"本身也是真词"的缩写写例外（`cos` 是余弦、`til` 是芝麻），
 * 而那张例外表没有尽头。只收查不到的词，展开永远发生在前三步都没中之后，
 * 顺序问题自动消失。
 *
 * 代价记在 BACKLOG #57：`cos` / `til` 这类词会给出书面义而不是口语义。
 *
 * ## 为什么值这么点还要做
 *
 * 真实语料实测**只值 0.07 个百分点**（`cuz`×30 + `gonna`×4，共 34 词次 / 47,155）。
 * 按 lemma 那次定的"差距 < 1 个点就不做"判据，这一步本来该被砍掉。
 * 留着的理由是**成本结构不一样**：lemma 要多背 1.18 MB 和一条
 * research-only 授权，这张表是十几行代码、零体积、零授权；
 * 而且 §5.3b 明确要求这一步存在并且有阳性对照。
 *
 * ## 为什么每条要手写一句中文说明（v2.1-M2-4）
 *
 * 光给展开式不够：`gonna = going to` 之后，逐词去查 `going`（去、离去、
 * 工作情况）和 `to`（到、向）——**两个都不是 gonna 的意思**，拼起来反而误导。
 * 口语缩写的意思是**整体**的，不是两个词的释义相加。
 * 所以每条配一句手写的说明，那才是用户要的那一句。
 *
 * ⚠️ 展开式里的每个词仍然会**再走一遍 exact → case → lemma**（结果留在
 * `entries` 里给以后用），但**卡片不再把它们印出来**，理由同上。
 * 加新词之前先确认展开式的每个词在 ② 档里真的有释义，
 * 不然展开成功了却还是一张空卡片。`tests/unit/dict-query.test.ts` 有一条
 * 用例把整张表逐词对着真库验一遍。
 *
 * ⚠️ **第一版多放了 3 个词，是那条用例当场挡下来的**：
 * `gotcha` 是 ECDICT 的正式词条；`imma` 和 `em` 的**全大写形式**
 * （`IMMA` / `EM`）在 ② 档里——②档收全大写缩略词，于是四种大小写那一步
 * 会先命中它们。这三个留在表里就违反了上面那条口径，而且
 * `em → them` 会把"EM（字宽单位）"这个正经词条的释义盖掉。
 */
export interface Expansion {
  /** 展开成什么 */
  to: string
  /** 一句中文说明。**手写的**，不是从词典拼出来的 —— 理由见上 */
  note: string
}

export const ABBREVIATIONS: Readonly<Record<string, Expansion>> = {
  gonna: { to: 'going to', note: '将要、打算做某事' },
  wanna: { to: 'want to', note: '想要做某事' },
  gotta: { to: 'got to', note: '得、必须做某事' },
  lemme: { to: 'let me', note: '让我……' },
  gimme: { to: 'give me', note: '给我……' },
  dunno: { to: "don't know", note: '不知道' },
  cuz: { to: 'because', note: '因为（口语里最常见的写法）' },
  coz: { to: 'because', note: '因为（cuz 的另一种拼法）' },
  tryna: { to: 'trying to', note: '正想、正打算做某事' },
  hafta: { to: 'have to', note: '得、必须做某事' },
  shoulda: { to: 'should have', note: '本该做而没做' },
  woulda: { to: 'would have', note: '本来会……（但没发生）' },
  coulda: { to: 'could have', note: '本来能……（但没做到）' },
  musta: { to: 'must have', note: '想必已经……（对过去的推测）' },
  innit: { to: "isn't it", note: '……对吧（英式口语的反问尾巴）' },
}

/** 展开式切成词。展开式都是我们自己写的，所以只按空格切就够 */
function expansionWords(phrase: string): string[] {
  return phrase.split(' ').filter((w) => w.length > 0)
}

/**
 * 按 §5.3 的顺序查一个词。命中返回命中在哪一步，全都不中返回 `null`。
 *
 * 查不到**不是错误**：§5.3a 实测词组命中率只有个位数，界面要按
 * "正常的下一步"做（给 AI 解词入口），不是报错态。所以这里返回 `null`
 * 而不是抛异常。
 *
 * @param steps 要走哪几步。默认全走；§5.3b 的阳性对照靠传一个短数组来"关掉一步"。
 */
export function lookupIn(
  table: DictTable,
  rawTerm: string,
  steps: readonly DictStep[] = DICT_STEPS,
): DictHit | null {
  const term = normalizeApostrophes(rawTerm).trim().replace(/\s+/g, ' ')
  if (!term) return null

  const on = (s: DictStep) => steps.includes(s)
  const variants = caseVariants(term)

  // ① 原样 / ② 四种大小写
  for (let i = 0; i < variants.length; i++) {
    // 原样那一次属于 exact，其余属于 case；关掉 case 就只试第一个
    if (i > 0 && !on('case')) break
    if (i === 0 && !on('exact')) continue
    const entry = table.entry(variants[i])
    if (entry) {
      return {
        step: i === 0 ? 'exact' : 'case',
        term: rawTerm,
        words: [entry.word],
        entries: [entry],
        // ⚠️ 原样命中之后**仍然要问一次还原表**，否则 saw → see 整个丢掉（见 DictHit.also）
        also: on('lemma') ? alsoOf(table, variants, entry.word) : [],
      }
    }
  }

  // ③ 词形还原。每种大小写都去问一遍，拿到的原型再走一次四种大小写
  if (on('lemma')) {
    const hit = viaLemma(table, variants, on('case'))
    // 还原自己命中时 also 为空：entries 里装的已经是原型的词条，再给一遍就是重复
    if (hit) return { step: 'lemma', term: rawTerm, words: hit.map((e) => e.word), entries: hit, also: [] }
  }

  // ④ 缩写展开。展开式里的每个词再走一遍前三步
  if (on('abbrev')) {
    const ex = ABBREVIATIONS[term] ?? ABBREVIATIONS[term.toLowerCase()]
    if (ex) {
      const words: string[] = []
      const entries: DictEntry[] = []
      for (const w of expansionWords(ex.to)) {
        // 展开式内部用 exact+case+lemma 查，不再递归展开（展开式里不会有缩写）
        const sub = lookupIn(table, w, ['exact', 'case', 'lemma'])
        if (!sub) continue
        words.push(...sub.words)
        entries.push(...sub.entries)
      }
      /*
        ⚠️ 一个词都没查到也算命中这一步。
        卡片至少能说"gonna 就是 going to"，这比"词典里没有"有用得多——
        §5.3a 那条"查不到要做成正常的下一步"针对的是真的无话可说，
        而这里是有话可说的：展开式 + 那一句手写说明。
      */
      return {
        step: 'abbrev',
        term: rawTerm,
        words,
        entries,
        expandedTo: ex.to,
        expandedNote: ex.note,
        also: [],
      }
    }
  }

  /*
    没有第五步。「按词组查」是死代码——那 6 个含空格的词条在 ① ② 就中了，
    见 DictStep 的注释。多词选中走到这儿就是查不到，交给 AI 解词（§5.3a）。
  */
  return null
}

/**
 * 「它也可能是某个词的变形」：原样命中之后再问一遍还原表。
 *
 * `matched` 是刚刚命中的那个词——要把它自己排除掉，否则
 * 「`saw` 也可能是 `saw` 的变形」这种话会印到卡片上。
 */
function alsoOf(table: DictTable, variants: string[], matched: string): AlsoRef[] {
  const out: AlsoRef[] = []
  const seen = new Set<string>([matched.toLowerCase()])
  for (const v of variants) {
    for (const ref of table.lemmasOf(v)) {
      const key = ref.word.toLowerCase()
      if (seen.has(key)) continue
      const entry = table.entry(ref.word) ?? table.entry(ref.word.toLowerCase())
      // 原型在本档里没有词条就不提：只说"它是 X 的过去式"而给不出 X 是什么意思，
      // 等于把用户推到一个查不到的词上
      if (!entry) continue
      seen.add(key)
      out.push({ word: entry.word, kind: ref.kind, entry })
    }
  }
  return out
}

/** ③ 的内部：词形 → 原型 → 原型的词条。一个词形可以有多个原型（saw → see / saw），全给 */
function viaLemma(table: DictTable, variants: string[], caseOn: boolean): DictEntry[] | null {
  const out: DictEntry[] = []
  const seen = new Set<string>()
  for (const v of caseOn ? variants : variants.slice(0, 1)) {
    for (const ref of table.lemmasOf(v)) {
      for (const lv of caseOn ? caseVariants(ref.word) : [ref.word]) {
        const entry = table.entry(lv)
        if (entry && !seen.has(entry.word)) {
          seen.add(entry.word)
          out.push(entry)
        }
      }
    }
  }
  return out.length > 0 ? out : null
}
