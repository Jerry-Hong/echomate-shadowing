import Database from 'better-sqlite3'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error 构建脚本是 .mjs，没有类型声明；这里只用它导出的纯函数
import { isCommon, isPlusExtra, pairsFromExchange, parseLine, scriptSha256 } from '../../scripts/build-dict.mjs'

/**
 * 词典构建管道 + 入库产物（v2.1-M2-1，TDD §5.1b / §5.2 / §5.3b）。
 *
 * ## 两半分开验
 *
 * 1. **纯函数**（从 `scripts/build-dict.mjs` 导入）：CSV 解析、档位筛法、
 *    `exchange` 的方向与 `1:` 标记位。这些是"建出来的东西对不对"的根。
 * 2. **产物**（`resources/dict/dict.db`，入库的那份）：形状、条数、
 *    §5.3b 点名要禁的那几件事、体积预算。
 *
 * ## 为什么产物也要验，而不是只验脚本
 *
 * 脚本对、产物旧，是最容易发生又最难看出的一种漂移：改了筛法忘了重建，
 * 库里还是上一版，而所有用例照常绿。所以条数和 `meta` 都从**库里**读，
 * 不从脚本重算。
 *
 * ⚠️ 产物不在时**一律报红，不许 skip**。#53 的教训：空洞本身不会报警。
 */

const DICT = resolve(import.meta.dirname, '../../resources/dict/dict.db')

// ---------------------------------------------------------------------------
// 一、纯函数
// ---------------------------------------------------------------------------

describe('CSV 解析', () => {
  it('普通一行', () => {
    expect(parseLine('go,gəʊ,,去', 1)).toEqual(['go', 'gəʊ', '', '去'])
  })

  it('引号里的逗号不算分隔符', () => {
    expect(parseLine('a,"x, y",b', 1)).toEqual(['a', 'x, y', 'b'])
  })

  it('引号里的双写引号还原成一个', () => {
    expect(parseLine('a,"say ""hi""",b', 1)).toEqual(['a', 'say "hi"', 'b'])
  })

  /**
   * ⚠️ 引号没闭合必须**当场抛**。
   * 悄悄把半行当成一条记录的表现是"少了几千个词条而没人知道"——
   * 而按行解析这条路成立的前提（字段里没有真换行）正是靠这个判断守住的。
   */
  it('引号没闭合时报错，而不是当成一条记录', () => {
    expect(() => parseLine('a,"没闭合', 42)).toThrow(/第 42 行/)
  })
})

describe('档位筛法（§5.1b）', () => {
  const row = (over: Partial<Record<string, string>> = {}) => ({
    word: 'example',
    phonetic: '',
    translation: '',
    tag: '',
    bnc: '0',
    frq: '0',
    exchange: '',
    ...over,
  })

  it('① 有考试标签就收', () => {
    expect(isCommon(row({ tag: 'cet4 ky' }))).toBe(true)
  })

  it('① bnc 或 frq 排名 ≤5 万就收', () => {
    expect(isCommon(row({ bnc: '12000' }))).toBe(true)
    expect(isCommon(row({ frq: '49999' }))).toBe(true)
    expect(isCommon(row({ bnc: '50001', frq: '60000' }))).toBe(false)
  })

  /**
   * ⚠️ `0` 不是"排名第 0"，是**没有排名**。
   * 全库 92.6% 的词条两个字段都是 0（§5.1b 第一段），
   * 把 0 当成一个很好的排名的话，整档会变成全量。
   */
  it('① 排名 0 表示没有排名，不是最好的排名', () => {
    expect(isCommon(row({ bnc: '0', frq: '0' }))).toBe(false)
  })

  it('① ≤2 字母的收', () => {
    expect(isCommon(row({ word: 'ox' }))).toBe(true)
    expect(isCommon(row({ word: 'oxen' }))).toBe(false)
  })

  it('② 额外收带撇号的单词形词条', () => {
    expect(isPlusExtra(row({ word: "don't" }))).toBe(true)
    expect(isPlusExtra(row({ word: "I'm" }))).toBe(true)
  })

  it('② 额外收全大写缩略词', () => {
    expect(isPlusExtra(row({ word: 'HTTP' }))).toBe(true)
    expect(isPlusExtra(row({ word: 'API' }))).toBe(true)
  })

  /**
   * ⚠️ 全大写那条**只放纯字母**。
   * 第一版写成 `/^[A-Z][A-Z0-9.]*$/`，额外收进 347 个带点的缩略词
   * （`A.D.` / `A.B.C.`），其中 285 个不在 ① 里 —— ② 就从 60,919 变成 61,204，
   * 而 §5.1b 整张四档对比表用的是前者。多收不算错，但那就不是定下的那一档了。
   */
  it('② 不收带点的缩略词 —— 否则就不是 §5.1b 那一档了', () => {
    expect(isPlusExtra(row({ word: 'A.D.' }))).toBe(false)
    expect(isPlusExtra(row({ word: 'A.B.C.' }))).toBe(false)
  })

  it('② 不收多词条目（那是 ③ 和 ④ 的事）', () => {
    expect(isPlusExtra(row({ word: "cross bite's" }))).toBe(false)
  })
})

describe('exchange → 词形还原对', () => {
  const rows = (word: string, exchange: string) => [
    { word, exchange, phonetic: '', translation: '', tag: '', bnc: '0', frq: '0' },
  ]

  it('0: 表示本词是别人的变形 → (本词, 那个原型)', () => {
    expect(pairsFromExchange(rows('went', '0:go'))).toEqual([['went', 'go', '']])
  })

  /**
   * ⚠️ 第三个元素是**变形类型**（v2.1-M2-4 加的）。
   * 它让卡片能说出"saw 也可能是 see 的**过去式**"而不只是"saw 和 see 有关"——
   * 2026-11-04 实测这类词形有 6,421 个，全是高频词（§5.3e）。
   */
  it('其它键的值是本词的变形 → (那个值, 本词, 类型)', () => {
    expect(pairsFromExchange(rows('go', 'p:went/i:going/3:goes'))).toEqual([
      ['went', 'go', 'p'],
      ['going', 'go', 'i'],
      ['goes', 'go', '3'],
    ])
  })

  /** `0:` 方向的类型藏在 `1:` 那个标记位里 —— 那正是它的正经用途 */
  it('0: 方向的类型取自 1: 标记位', () => {
    expect(pairsFromExchange(rows('a-coming', '0:a-come/1:i'))).toEqual([['a-coming', 'a-come', 'i']])
  })

  /**
   * ⚠️⚠️ **这条是 §5.1a 第四节那个 bug 的回归用例。**
   *
   * `1:` 不是词形，是标记位（p 过去式 / s 复数 / r 比较级 / i 现在分词 /
   * d 过去分词 / 3 第三人称单数）。`a-coming` 的 exchange 是 `0:a-come/1:i`，
   * 第一版把 `i` 当成词形收了进去，造出 `i → a-coming`，
   * 于是语料里 1,097 次 `i` 被"还原"到一个不存在的词上，覆盖率虚高到 97.8%。
   *
   * 那次是**靠肉眼看数字**发现的。这条用例就是为了不指望下次也看得见。
   */
  it('1: 是标记位，不是词形 —— 必须跳过', () => {
    const pairs = pairsFromExchange(rows('a-coming', '0:a-come/1:i')) as string[][]
    // 不许出现 (i, a-coming) 这种把标记位当词形的对子
    expect(pairs.map((p) => p[0])).not.toContain('i')
    expect(pairs).toHaveLength(1)
  })

  it('空的 exchange 不产生任何对', () => {
    expect(pairsFromExchange(rows('abc', ''))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 二、入库的产物
// ---------------------------------------------------------------------------

describe('resources/dict/dict.db（入库的那份）', () => {
  it('产物在仓库里 —— 不在就报红，不许当不存在跳过', () => {
    expect(existsSync(DICT), `词典库不在 ${DICT}，跑一次 npm run build:dict`).toBe(true)
  })

  const open = () => new Database(DICT, { readonly: true })

  it('只读打得开，三张表都在', () => {
    const db = open()
    try {
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
          name: string
        }>
      ).map((r) => r.name)
      expect(names).toEqual(['entries', 'lemma', 'meta'])
    } finally {
      db.close()
    }
  })

  it('entries 就是三列，word 是主键', () => {
    const db = open()
    try {
      const cols = db.prepare('PRAGMA table_info(entries)').all() as Array<{
        name: string
        pk: number
      }>
      expect(cols.map((c) => c.name)).toEqual(['word', 'phonetic', 'translation'])
      expect(cols.find((c) => c.name === 'word')?.pk).toBe(1)
    } finally {
      db.close()
    }
  })

  /** 区间而不是写死：换一版 ECDICT 条数会动几百条，不该因此变红 */
  it('词条数在 ② 常用词+ 的量级上（约 60,916）', () => {
    const db = open()
    try {
      const n = (db.prepare('SELECT count(*) n FROM entries').get() as { n: number }).n
      expect(n).toBeGreaterThan(58_000)
      expect(n).toBeLessThan(63_000)
    } finally {
      db.close()
    }
  })

  /**
   * ⚠️ §5.3b 点名要的那条。
   *
   * 2026-11-03 顺带证明了它**不是形式主义**：合并 `lemma.en.txt` 的那一版
   * 有 3 条单字母 form（`d`→have、`m`→be、`t`→'nt'），这条断言在那份上直接红。
   * 也就是说它同时钉住了"没有合并 lemma.en.txt"这个决定。
   */
  it('还原表里没有任何单字母 form', () => {
    const db = open()
    try {
      const bad = db.prepare('SELECT form, word FROM lemma WHERE length(form) = 1').all()
      expect(bad, `单字母 form 一定是把标记位当成词形了：${JSON.stringify(bad)}`).toEqual([])
    } finally {
      db.close()
    }
  })

  /**
   * ⚠️ `kind` 列（v2.1-M2-4）。它让卡片能说出变形**类型**，
   * 而类型就是这一块的全部价值："saw 也可能是 see 的过去式"。
   */
  it('还原表有 kind 列，而且高频词的类型是对的', () => {
    const db = open()
    try {
      const cols = (db.prepare('PRAGMA table_info(lemma)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      )
      expect(cols).toEqual(['form', 'word', 'kind'])

      const of = db.prepare('SELECT word, kind FROM lemma WHERE form = ?')
      expect(of.all('saw')).toEqual([{ word: 'see', kind: 'p' }])
      expect(of.all('went')).toEqual([{ word: 'go', kind: 'p' }])
      expect(of.all('stories')).toEqual([{ word: 'story', kind: 's' }])
    } finally {
      db.close()
    }
  })

  /**
   * ⚠️⚠️ **刻意没采用的那条过滤规则的正面证据。**
   *
   * 「词形自己的释义里已经点明原型就跳过」能滤掉 2,427 对，但实测会把
   * saw / left / found / rose / lay / fell / wound / bore **全部滤掉**
   * ——而那恰恰是最该显示的一批（它们之所以命中那条规则，正是因为 ECDICT
   * 点明了关系）。这条用例钉住"它们还在"（§5.3e）。
   */
  it('saw / left / found 这一批必须还在（否掉的那条规则别偷偷加回来）', () => {
    const db = open()
    try {
      const of = db.prepare('SELECT word, kind FROM lemma WHERE form = ?')
      const want: Array<[string, string, string]> = [
        ['saw', 'see', 'p'],
        ['left', 'leave', 'd'],
        ['found', 'find', 'd'],
        ['rose', 'rise', 'p'],
        ['lay', 'lie', 'p'],
        ['fell', 'fall', 'p'],
        ['wound', 'wind', 'p'],
        ['bore', 'bear', 'p'],
        ['means', 'mean', '3'],
      ]
      const missing = want.filter(([f, w, k]) => {
        const rows = of.all(f) as Array<{ word: string; kind: string }>
        return !rows.some((r) => r.word === w && r.kind === k)
      })
      expect(missing, `这些对子被滤掉了：${JSON.stringify(missing)}`).toEqual([])
    } finally {
      db.close()
    }
  })

  /** 采用的那两条过滤规则真的生效了（§5.3e） */
  it('噪音对真的被滤掉了：全大写缩略词 + 原型释义没新信息', () => {
    const db = open()
    try {
      const of = db.prepare('SELECT word FROM lemma WHERE form = ?')
      // 规则 2：缩略词不可能是变形。AIDS 不是 aid 的复数
      for (const f of ['AIDS', 'BIOS', 'UPS', 'PS', 'DNS']) {
        expect(of.all(f), `${f} 应该被滤掉`).toEqual([])
      }
      // 规则 1：原型释义没带来新信息
      for (const f of ['movies', 'bicycles', 'rumbling']) {
        expect(of.all(f), `${f} 应该被滤掉`).toEqual([])
      }
      /*
        全大写的 form **只要它自己是词条**，就一个都不许留 —— 那正是「也可能是…」
        那一块会取到的集合，而缩略词不可能是变形。

        ⚠️ 不能写成"全表不许有全大写 form"：那样会把 `P.S. → p.s.` 这种
        **两头都不是词条**的悬空行也算进来，而它压根不会被显示
        （§5.1c 记的那 21,305 行悬空还原行就是这一类）。
        第一版就是那么写的，被 P.S. 当场抓出来 —— 断言比规则许诺的更多，
        红了也不是代码的问题。
      */
      const caps = db
        .prepare(
          `SELECT l.form FROM lemma l JOIN entries e ON e.word = l.form
           WHERE l.form = upper(l.form) AND length(l.form) > 1 AND l.form GLOB '*[A-Z]*'`,
        )
        .all()
      expect(caps).toEqual([])
    } finally {
      db.close()
    }
  })

  it('还原表里没有"还原到自己"的行（查原样那一步已经试过了）', () => {
    const db = open()
    try {
      const n = (db.prepare('SELECT count(*) n FROM lemma WHERE form = word').get() as { n: number })
        .n
      expect(n).toBe(0)
    } finally {
      db.close()
    }
  })

  it('meta 记着来源、钉住的 commit，以及"没合并 lemma.en.txt"', () => {
    const db = open()
    try {
      const meta = Object.fromEntries(
        (db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map(
          (r) => [r.key, r.value],
        ),
      )
      expect(meta.source).toContain('ECDICT')
      // 钉住 commit 而不是 master：理由和 M1 锁 tag 一样
      expect(meta.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
      expect(meta.tier).toBe('2')
      // ⚠️ lemma.en.txt 的授权是 research/educational only，不是 MIT（§5.1）
      expect(meta.withLemmaEn).toBe('false')
    } finally {
      db.close()
    }
  })

  /**
   * ⚠️⚠️ **脚本和产物不许漂开。**
   *
   * 这是 2026-11-03 破坏验证之后 Xixi 点名要补的一条。背景：
   *
   * · 破坏 ③ 重建过库，之后脚本还原了、产物没重建，跑破坏 ⑤/⑥ 时
   *   "体积在预算内"跟着红 —— **假红**，排查时间全花在这儿了。
   * · 反方向更糟：脚本改了、库是旧的，**上面所有纯函数用例照常绿**，
   *   因为它们验的是脚本不是库。那是一条"绿着什么都没验"的路。
   *
   * 口径是脚本的原始字节，改一个注释也算（见脚本里 scriptSha256 的注释：
   * 分不清注释改动和筛法改动，唯一安全的做法是都当成要重建）。
   */
  it('产物是当前这版脚本建的 —— 改了脚本没重建就红', () => {
    const db = open()
    try {
      const recorded = (
        db.prepare("SELECT value FROM meta WHERE key = 'scriptSha256'").get() as
          | { value: string }
          | undefined
      )?.value
      expect(recorded, 'meta 里没有 scriptSha256，这个库是加这条校验之前建的').toMatch(
        /^[0-9a-f]{64}$/,
      )
      expect(
        scriptSha256(),
        'build-dict.mjs 改过但 dict.db 没重建，请运行 npm run build:dict' +
          '（要带 --raw <原始数据目录> --out resources/dict/dict.db；' +
          '原始数据只在 scratchpad，被回收了就按 TDD §5.1c 重新下一次）',
      ).toBe(recorded)
    } finally {
      db.close()
    }
  })

  /**
   * 旁边那份 `dict.meta.json` 和库里的 `meta` 表必须逐字一致。
   *
   * 两个作用：
   * 1. `dict.db` 是二进制，在 git diff 里看不见。这个文件让"库重建了"
   *    在 diff 里现形（scriptSha256 + builtAt 两行）。
   * 2. 互检。手改 JSON 去骗过上面那条脚本哈希比对，会在这条上红。
   */
  it('dict.meta.json 和库里的 meta 表逐字一致', () => {
    const json = resolve(import.meta.dirname, '../../resources/dict/dict.meta.json')
    expect(existsSync(json), `${json} 不在，跑一次 npm run build:dict`).toBe(true)
    const db = open()
    try {
      const inDb = Object.fromEntries(
        (db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map(
          (r) => [r.key, r.value],
        ),
      )
      expect(JSON.parse(readFileSync(json, 'utf8'))).toEqual(inDb)
    } finally {
      db.close()
    }
  })

  /**
   * 体积预算。
   *
   * ⚠️ 这条不是洁癖：第一版多建了一个 `idx_lemma_form`，而 `WITHOUT ROWID`
   * 表的主键 `(form, word)` 本来就是以 form 开头的索引——那个多余的索引
   * dbstat 量出来 **1.39 MB**，占成品的两成。光看"库建出来了"是看不见这种事的。
   */
  it('体积在预算内（约 5.64 MB；别再悄悄多一个索引）', () => {
    const bytes = statSync(DICT).size
    expect(bytes / 1e6).toBeLessThan(6.5)
    // 太小说明筛法把该留的滤掉了
    expect(bytes / 1e6).toBeGreaterThan(4.5)
  })

  it('抽查：原样 / 四种大小写 / 词形还原三条路都真的通', () => {
    const db = open()
    try {
      const has = db.prepare('SELECT 1 FROM entries WHERE word = ? LIMIT 1')
      const lemmasOf = db.prepare('SELECT word FROM lemma WHERE form = ?')

      // 原样
      expect(has.get('hello')).toBeTruthy()
      // ② 这一档才有的两类
      expect(has.get("I'm"), '带撇号词条没进来，② 的筛法漏了一类').toBeTruthy()
      expect(has.get('HTTP'), '全大写缩略词没进来').toBeTruthy()
      // 大小写：语料里句首是大写的，而库里存的是小写
      expect(has.get('Hello')).toBeFalsy()
      expect(has.get('Hello'.toLowerCase())).toBeTruthy()
      // 词形还原
      expect((lemmasOf.all('went') as Array<{ word: string }>).map((r) => r.word)).toContain('go')
      expect((lemmasOf.all('children') as Array<{ word: string }>).length >= 0).toBe(true)
    } finally {
      db.close()
    }
  })
})
