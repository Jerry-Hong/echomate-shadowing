import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  ABBREVIATIONS,
  DICT_STEPS,
  caseVariants,
  isMultiWord,
  lookupIn,
  normalizeApostrophes,
  type DictStep,
  type DictTable,
} from '../../electron/main/services/dict-query'
import { LocalDict, dictPathCandidates, findDictPath, openLocalDict } from '../../electron/main/services/local-dict'

/**
 * 查询路径（v2.1-M2-2，TDD §5.3 / §5.3b）。
 *
 * ## 三层，分开验
 *
 * 1. **规则**：用手搓的假表，逐条验五步的顺序和边界。假表的好处是
 *    "这个词该不该在库里"完全由我说了算，不受换一版 ECDICT 影响。
 * 2. **真库**：换上 `resources/dict/dict.db`，验规则在真数据上也成立——
 *    §5.3b 点名要求的 fixture 覆盖率和"每个词走的是标注的那一步"在这一层。
 * 3. **阳性对照**：关掉某一步，断言命中率**真的掉**。
 *    （记忆点：替身不发真实请求，请求形状验不到；同理，没人正面验过的那一步，
 *    删了也不会红。§5.3b 把这件事写成了硬要求。）
 */

// ---------------------------------------------------------------------------
// 一、规则（假表）
// ---------------------------------------------------------------------------

/** 手搓一张表。`entries` 是库里有的词，`lemma` 是词形 → 原型 */
function fakeTable(
  entries: string[],
  /** 词形 → [原型, 变形类型]。类型可省，默认当过去式 */
  lemma: Record<string, Array<string | [string, string]>> = {},
): DictTable {
  const set = new Set(entries)
  return {
    entry: (w) => (set.has(w) ? { word: w, phonetic: `/${w}/`, translation: `${w} 的释义` } : null),
    // 假表也按真实现的约定来：只给**库里有词条**的原型（见 DictTable.lemmasOf）
    lemmasOf: (f) =>
      (lemma[f] ?? [])
        .map((x) => (typeof x === 'string' ? { word: x, kind: 'p' } : { word: x[0], kind: x[1] }))
        .filter((r) => set.has(r.word)),
  }
}

describe('撇号归一', () => {
  it('弯撇号变成直撇号', () => {
    expect(normalizeApostrophes('it’s')).toBe("it's")
    expect(normalizeApostrophes('I’m')).toBe("I'm")
  })

  it('直撇号原样不动', () => {
    expect(normalizeApostrophes("don't")).toBe("don't")
  })

  /**
   * ⚠️ 这条是真实语料上抓到的：`it's`（直）命中、`it’s`（弯）不命中。
   * 库里存的是直撇号，而补标点那一步是 LLM 生成的文本，用哪种撇号由它决定。
   */
  it('弯撇号的词也能查到（否则整类带撇号的词看模型心情）', () => {
    const t = fakeTable(["it's"])
    expect(lookupIn(t, 'it’s')?.step).toBe('exact')
  })
})

describe('四种大小写', () => {
  it('顺序是 原样 → 全小写 → 首字母大写 → 全大写', () => {
    expect(caseVariants('hTtp')).toEqual(['hTtp', 'http', 'Http', 'HTTP'])
  })

  it('去重，而且原样永远排第一（靠下标区分 exact 和 case）', () => {
    expect(caseVariants('go')).toEqual(['go', 'Go', 'GO'])
    expect(caseVariants('HTTP')).toEqual(['HTTP', 'http', 'Http'])
  })

  it('句首大写的词靠全小写那一级命中', () => {
    const t = fakeTable(['hello'])
    expect(lookupIn(t, 'Hello')?.step).toBe('case')
    expect(lookupIn(t, 'Hello')?.words).toEqual(['hello'])
  })

  it('语料里小写、库里大写的也能中（反方向）', () => {
    expect(lookupIn(fakeTable(['HTTP']), 'http')?.step).toBe('case')
  })
})

describe('词形还原', () => {
  const t = fakeTable(['go', 'see', 'saw'], { went: ['go'], saw: ['see'] })

  it('变形能找到原型', () => {
    const hit = lookupIn(t, 'went')
    expect(hit?.step).toBe('lemma')
    expect(hit?.words).toEqual(['go'])
  })

  /** 一个词形可以有多个原型（saw = see 的过去式，也是"锯"），全给出来让卡片都列上 */
  it('多个原型全给，而且原样命中优先于还原', () => {
    // saw 自己就是词条 → 该走 exact，不该被还原抢走
    expect(lookupIn(t, 'saw')?.step).toBe('exact')
  })

  it('句首大写 + 要还原，两步叠起来也通', () => {
    expect(lookupIn(t, 'Went')?.step).toBe('lemma')
  })

  /**
   * ⚠️ 原型在库里没有词条时**不算命中**。
   * 真库里 61,086 行还原表有 21,305 行是这种情况（原型不在 ② 档里）。
   * 算命中的表现是"查到了但卡片上一个字都没有"。
   */
  it('原型没有词条就不算命中', () => {
    const t2: DictTable = {
      entry: () => null,
      lemmasOf: (f) => (f === 'went' ? [{ word: 'go', kind: 'p' }] : []),
    }
    expect(lookupIn(t2, 'went')).toBeNull()
  })
})

/**
 * 「它也可能是某个词的变形」（v2.1-M2-4，§5.3e）。
 *
 * ⚠️ 这一组补得晚：破坏验证 ③（原样命中后不再问还原表）**单测全绿、
 * 只有 e2e 红**——因为 `also` 当时只有界面那一层验过。
 * 规则层的东西要在规则层验，否则它的归因永远要绕一圈界面。
 */
describe('也可能是某个词的变形', () => {
  // saw 本身是词条（锯子），同时又是 see 的过去式
  const t = fakeTable(['saw', 'see'], { saw: [['see', 'p']] })

  it('原样命中之后仍然给出原型和它的释义', () => {
    const hit = lookupIn(t, 'saw')
    expect(hit?.step).toBe('exact')
    expect(hit?.entries[0].word).toBe('saw')
    expect(hit?.also).toHaveLength(1)
    expect(hit?.also[0]).toMatchObject({ word: 'see', kind: 'p' })
    // 这一块的价值是原型**自己的释义**，不是关系名
    expect(hit?.also[0].entry.translation).toContain('see')
  })

  it('大小写命中之后也给', () => {
    expect(lookupIn(t, 'Saw')?.step).toBe('case')
    expect(lookupIn(t, 'Saw')?.also.map((a) => a.word)).toEqual(['see'])
  })

  /** 不许出现「saw 也可能是 saw 的变形」 */
  it('不把命中的词自己列进去', () => {
    const self = fakeTable(['bite'], { bite: [['bite', 'p']] })
    expect(lookupIn(self, 'bite')?.also).toEqual([])
  })

  /** 原型在本档里没有释义就不提：给不出"它是什么意思"，等于把用户推到一个查不到的词上 */
  it('原型没有词条就不提', () => {
    const t2 = fakeTable(['saw'], { saw: [['see', 'p']] })
    expect(lookupIn(t2, 'saw')?.also).toEqual([])
  })

  /** 词形还原自己命中时为空：entries 里已经是原型的词条了，再给一遍就是重复 */
  it('词形还原命中时为空', () => {
    const t3 = fakeTable(['go'], { went: [['go', 'p']] })
    const hit = lookupIn(t3, 'went')
    expect(hit?.step).toBe('lemma')
    expect(hit?.also).toEqual([])
  })

  /** 关掉词形还原那一步，also 也跟着没有 —— 它用的是同一张表 */
  it('关掉 lemma 那一步之后不再给', () => {
    expect(lookupIn(t, 'saw', ['exact', 'case'])?.also).toEqual([])
  })
})

describe('缩写展开', () => {
  const t = fakeTable(['going', 'to', 'because', 'them'])

  it('展开成整串，并逐词给释义（Xixi 定的 A 方案）', () => {
    const hit = lookupIn(t, 'gonna')
    expect(hit?.step).toBe('abbrev')
    expect(hit?.expandedTo).toBe('going to')
    expect(hit?.words).toEqual(['going', 'to'])
    expect(hit?.entries).toHaveLength(2)
  })

  it('单词的展开式也一样（cuz → because）', () => {
    expect(lookupIn(t, 'cuz')?.expandedTo).toBe('because')
    expect(lookupIn(t, 'cuz')?.expandedNote).toContain('因为')
    expect(lookupIn(t, 'cuz')?.words).toEqual(['because'])
  })

  it('句首大写的缩写也认', () => {
    expect(lookupIn(t, 'Cuz')?.expandedTo).toBe('because')
  })

  /**
   * ⚠️ 展开式里的词一个都没查到时，**仍然算命中这一步**。
   * 卡片至少能说"gonna 就是 going to"，这比"词典里没有"有用。
   */
  it('展开式里一个词都查不到也算命中（至少能说出等价式）', () => {
    const hit = lookupIn(fakeTable([]), 'gonna')
    expect(hit?.step).toBe('abbrev')
    expect(hit?.expandedTo).toBe('going to')
    expect(hit?.entries).toEqual([])
  })

  /**
   * ⚠️⚠️ **展开表里不许放词典本身查得到的词**（Xixi 2026-11-03 定）。
   *
   * 放了就得让展开优先于原样命中，而一旦展开优先，就要为每个"本身也是真词"
   * 的缩写写例外（`cos` 是余弦、`til` 是芝麻）。这条用例钉住那个口径：
   * 库里有 `kinda` 的时候，`kinda` 必须走 exact。
   */
  it('词典本身有这个词时，原样命中优先（展开表不许抢）', () => {
    /*
      ⚠️ 这里必须用**表里真有的键**（`cuz`）。
      第一版用的是 `kinda`——它不在展开表里，所以无论展开排第几这条都绿，
      等于什么都没验。破坏验证 ⑤（把展开提到第一步）当时全绿，就是它漏的。
      用 `cuz` 才有可观察的差别：原样优先 → exact，展开优先 → abbrev。
    */
    expect(ABBREVIATIONS.cuz).toMatchObject({ to: 'because' })
    expect(lookupIn(fakeTable(['cuz', 'because']), 'cuz')?.step).toBe('exact')
  })

  /** ECDICT 自己收了的那些口语缩写不许进表（放了就得为 cos / til 写例外，BACKLOG #57） */
  it('词典已经收了的缩写不在表里', () => {
    for (const w of ['kinda', 'sorta', 'outta', "ain't", "y'all", 'cos', 'til', 'em', 'gotcha', 'imma']) {
      expect(ABBREVIATIONS[w], `${w} 不该在展开表里`).toBeUndefined()
    }
  })
})

/**
 * ⚠️⚠️ **「按词组查」不是一个步骤。**
 *
 * §5.3 原来写的是"仍不中则按词组查"。M2-2 实现时第一版照着写了，
 * 结果这一组用例当场证明它是**死代码**：② 档里含空格的词条一共 6 个，
 * 而它们在第 ① ② 步就全中了（`ice cream` 走 exact、`Ice Cream` 走 case），
 * 那个"词组步骤"永远轮不到执行。所以它被删掉了，这一组改成钉住
 * **多词选中不需要特殊处理**这件事。
 */
describe('多词选中（没有单独的词组步骤）', () => {
  const t = fakeTable(['ice cream'])

  it('含空格的词条走的是原样命中', () => {
    expect(lookupIn(t, 'ice cream')?.step).toBe('exact')
  })

  it('多词 + 大小写：靠全小写那一级，和单词走同一条路', () => {
    expect(lookupIn(t, 'Ice Cream')?.step).toBe('case')
  })

  it('中间多个空格先压成一个', () => {
    expect(lookupIn(t, '  ice   cream  ')?.step).toBe('exact')
  })

  it('isMultiWord 认得出多词选中（卡片要靠它决定走不走 AI）', () => {
    expect(isMultiWord('ice cream')).toBe(true)
    expect(isMultiWord('  hello  ')).toBe(false)
  })

  it('查不到就是 null —— 不抛（§5.3a：查不到是正常的下一步，不是错误）', () => {
    expect(lookupIn(t, 'pick up the phone')).toBeNull()
    expect(lookupIn(t, '')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 二、路径候选
// ---------------------------------------------------------------------------

describe('dict.db 的路径候选', () => {
  /**
   * ⚠️ 这一组能存在，全靠 `resourcesPath` 是**参数**而不是读 `process.resourcesPath`。
   * M1 破坏验证第 ⑥ 条：那个全局量在 dev 和单测里是 `undefined`，
   * 当时故意加一个错候选，1004 条单测全绿（§2.4）。
   */
  it('打包版的候选指向 Resources/dict/dict.db', () => {
    expect(dictPathCandidates({ resourcesPath: '/Fake.app/Contents/Resources', cwd: '/proj', env: {} })).toEqual([
      '/Fake.app/Contents/Resources/dict/dict.db',
      '/proj/resources/dict/dict.db',
    ])
  })

  it('没有 resourcesPath（dev / 单测）时只剩开发期那个候选', () => {
    expect(dictPathCandidates({ cwd: '/proj', env: {} })).toEqual(['/proj/resources/dict/dict.db'])
  })

  /**
   * ⚠️ `SHADOW_DICT_PATH` 设了就是**唯一**候选，不是插在最前面。
   *
   * 仓库里 `resources/dict/dict.db` 真的存在，所以"插在最前面"的话，
   * 指向一个不存在的文件会一路落到仓库那份上——于是"词典不在"那条路
   * 永远验不到。和 ytdlp 那边给候选传 cwd 是同一个理由。
   */
  it('SHADOW_DICT_PATH 设了就是唯一候选（否则"词典不在"验不到）', () => {
    const got = dictPathCandidates({
      resourcesPath: '/R',
      cwd: '/proj',
      env: { SHADOW_DICT_PATH: '/tmp/x.db' },
    })
    expect(got).toEqual(['/tmp/x.db'])
  })

  it('空字符串的环境变量不算候选', () => {
    expect(dictPathCandidates({ cwd: '/proj', env: { SHADOW_DICT_PATH: '' } })).toEqual([
      '/proj/resources/dict/dict.db',
    ])
  })

  it('仓库里那份找得到', () => {
    expect(findDictPath({ cwd: process.cwd(), env: {} })).toBe(
      resolve(process.cwd(), 'resources/dict/dict.db'),
    )
  })

  /** 找不到返回 null、不抛：上层要能区分"词典不在"和"这个词查不到"（§5.3a） */
  it('一个候选都不存在时返回 null，不抛', () => {
    expect(findDictPath({ cwd: '/nowhere-at-all', env: {} })).toBeNull()
    expect(openLocalDict({ cwd: '/nowhere-at-all', env: {} })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 三、真库 + §5.3b 的覆盖率与阳性对照
// ---------------------------------------------------------------------------

interface FixtureWord {
  word: string
  step: DictStep | 'none'
  why?: string
}

const fixture: FixtureWord[] = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../fixtures/dict-words.json'), 'utf8'),
).words

const dict = openLocalDict({ cwd: process.cwd(), env: {} })
afterAll(() => dict?.close())

describe('真库上的查询路径（resources/dict/dict.db）', () => {
  /** ⚠️ 词典不在就报红，不许 skip。#53 的教训：空洞本身不会报警 */
  it('词典打得开', () => {
    expect(dict, '打不开 resources/dict/dict.db，跑一次 npm run build:dict').not.toBeNull()
    expect(dict?.meta().tier).toBe('2')
  })

  const d = () => dict as LocalDict

  it('fixture 里每个词都命中在标注的那一步', () => {
    const wrong = fixture
      .map((f) => ({ ...f, got: d().lookup(f.word)?.step ?? 'none' }))
      .filter((f) => f.got !== f.step)
    expect(wrong, `这些词走的不是标注的那一步：${JSON.stringify(wrong, null, 2)}`).toEqual([])
  })

  /**
   * ⚠️ 这里**不写"总命中率 ≥ 85%"那种线**。
   *
   * 第一版就是那么写的，而它是个假断言：分母里有多少个"该查不到"的词
   * 完全由我自己决定，往 fixture 里多放两个专有名词就能把线压下去。
   * 一条可以靠改分母来满足的断言，验的是分母不是实现。
   *
   * 换成两条：**该中的全中**（100%，一个都不许漏）、**该不中的全不中**。
   * 比模糊的百分比线严格，而且不随 fixture 的构成漂移。
   */
  it('该命中的词 100% 命中', () => {
    const shouldHit = fixture.filter((f) => f.step !== 'none')
    const missed = shouldHit.filter((f) => d().lookup(f.word) === null)
    expect(missed, `这些词应该查得到却没查到：${JSON.stringify(missed)}`).toEqual([])
    expect(shouldHit.length).toBeGreaterThanOrEqual(40)
  })

  /** 反面：标成 none 的真的查不到。少了这条，"该中的全中"可以靠把查询路径放宽来骗过 */
  it('标成 none 的词真的查不到', () => {
    const shouldMiss = fixture.filter((f) => f.step === 'none')
    const unexpected = shouldMiss
      .map((f) => ({ word: f.word, got: d().lookup(f.word)?.step }))
      .filter((f) => f.got !== undefined)
    expect(unexpected, `这些词本该查不到：${JSON.stringify(unexpected)}`).toEqual([])
    expect(shouldMiss.length).toBeGreaterThanOrEqual(8)
  })

  /**
   * ⚠️ 展开表里每个词：**词典本身必须查不到**（否则就该走 exact，见上面那条口径），
   * 而且展开式里的词**必须至少有一个在库里有释义**——否则展开成功了还是空卡片。
   */
  it('展开表自己是对的：原词查不到、展开式查得到', () => {
    const bad: string[] = []
    for (const [k, v] of Object.entries(ABBREVIATIONS)) {
      if (d().lookup(k, ['exact', 'case', 'lemma'])) bad.push(`${k}：词典本身就有，不该进展开表`)
      // 每条都要有手写说明 —— 卡片上给用户看的就是它（逐词释义反而误导）
      if (!v.note.trim()) bad.push(`${k}：没有手写说明`)
      const found = v.to.split(' ').filter((w) => d().lookup(w, ['exact', 'case', 'lemma']))
      if (found.length === 0) bad.push(`${k} → ${v.to}：展开式里一个词都查不到，等于空卡片`)
    }
    expect(bad, bad.join('\n')).toEqual([])
  })

  it('还原表给的原型在库里真的有释义（不 join 就会出现空卡片）', () => {
    const hit = d().lookup('went')
    expect(hit?.step).toBe('lemma')
    expect(hit?.entries[0]?.word).toBe('go')
    expect(hit?.entries[0]?.translation.length).toBeGreaterThan(0)
  })
})

/**
 * §5.3b 的硬要求：**每一步都要有"关掉它就变红"的阳性对照**。
 *
 * 做法是给 `lookupIn` 传一个少一步的 `steps`，然后断言 fixture 的命中数
 * **真的掉下来**。只测"全开的时候是对的"，等于那一步删了也不会红。
 */
describe('§5.3b 阳性对照：关掉任一步，命中率必须掉', () => {
  const countHits = (steps: readonly DictStep[]) =>
    fixture.filter((f) => (dict as LocalDict).lookup(f.word, steps) !== null).length

  const withoutStep = (s: DictStep) => DICT_STEPS.filter((x) => x !== s)

  it('全开是基线', () => {
    expect(countHits(DICT_STEPS)).toBeGreaterThan(0)
  })

  /** 四步，一步一条。关掉哪一步都必须掉——这是 §5.3b 的硬要求 */
  for (const step of DICT_STEPS) {
    it(`关掉 ${step} 之后命中数下降`, () => {
      const all = countHits(DICT_STEPS)
      const less = countHits(withoutStep(step))
      expect(less, `关掉 ${step} 命中数没变（${all}），说明 fixture 里没有只靠这一步才中的词`).toBeLessThan(
        all,
      )
    })
  }

  /**
   * ⚠️ 关掉 exact **不会**让小写词退到 case 那一级兜住。
   *
   * 第一版用例是这么写的，错了：`caseVariants('hello')` 的第一个候选
   * 就是 `hello` 本身（去重之后），所谓"原样"和"全小写"对一个本来就小写的词
   * 是同一个候选。关掉 exact 就是真的查不到。
   * 这条留着，是为了下次别又按直觉写回去。
   */
  it('关掉 exact：本来就小写的词真的查不到（不是退到 case）', () => {
    expect((dict as LocalDict).lookup('hello', withoutStep('exact'))).toBeNull()
  })

  it('只留 exact 时，掉得最多', () => {
    expect(countHits(['exact'])).toBeLessThan(countHits(['exact', 'case']))
  })
})
