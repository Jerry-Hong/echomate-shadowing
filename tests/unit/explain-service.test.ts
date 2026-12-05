import { type LemmaRef, type LemmaResolver } from '@shared/explain-key'
import { EXPLAIN_MAX_TOKENS, EXPLAIN_REASONING_MAX_TOKENS } from '@shared/explain-max-tokens'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { countExplains, getExplain, putExplain } from '../../electron/main/services/ai-explain-store'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  PROMPT_VERSION,
  startExplain,
  type ExplainDeps,
  type ExplainInput,
} from '../../electron/main/services/explain-service'
import { FakeLlmProvider, type FakeStreamScript } from '../../electron/main/services/llm/fake'
import { IPA_RULE, buildExplainUser, explainSystem } from '../../electron/main/services/llm/prompt'
import { OpenAiCompatibleProvider } from '../../electron/main/services/llm/openai-compatible'
import { LlmError, type LlmProvider } from '../../electron/main/services/llm/types'
import { findVocabByTerm, listVocab, saveVocab } from '../../electron/main/services/vocab'

/**
 * AI 解词的编排层（v2.1-M3-2，TDD §6.4 / §6.5）。
 *
 * ## 这一组盯的是四件"错了也不报错"的事
 *
 * 1. **命中缓存不调模型** —— 而且要有阳性对照。只验"命中时调用次数是 0"的用例，
 *    在 provider 根本没接上的时候**同样是绿的**（v2 §11a 的教训）。
 * 2. **只有正常跑完才写缓存** —— 取消 / 出错 / 空输出都不许写。
 *    半截讲解进了库，命中之后不报错，表现是"这个词的讲解永远是断的"（§6.5）。
 * 3. **折叠之后讲解的主语是原型** —— went 折到 go 时，模型收到的是 go。
 * 4. **prompt_version 不一致按未命中处理** —— 否则 M4 换了骨架，用户看到的还是旧讲解。
 */

/** 真 dict.db 的实测关系（§6.4）：went/goes 指向 go，saw 自己是词条 */
const LEMMAS: Record<string, LemmaRef[]> = {
  went: [{ word: 'go', kind: 'p' }],
  goes: [{ word: 'go', kind: '3' }],
  saw: [{ word: 'see', kind: 'p' }],
}
const HEADWORDS = ['go', 'saw', 'see', 'story']

const dict: LemmaResolver = {
  isHeadword: (form) => HEADWORDS.includes(form.toLowerCase()),
  lemmas: (form) => LEMMAS[form.toLowerCase()] ?? [],
}

/** provider 建了几次 / 流开了几次都要能数出来——阳性对照全靠它 */
function counting(provider: LlmProvider = new FakeLlmProvider()) {
  const stats = { created: 0, streams: 0 }
  const wrapped: LlmProvider = {
    kind: provider.kind,
    model: provider.model,
    complete: (req) => provider.complete(req),
    stream: (req, opts) => {
      stats.streams++
      return provider.stream(req, opts)
    },
  }
  return {
    stats,
    createProvider: () => {
      stats.created++
      return wrapped
    },
  }
}

function deps(
  db: Db,
  provider?: LlmProvider,
  extra: Partial<ExplainDeps> = {},
): ExplainDeps & { stats: { created: number; streams: number } } {
  const { stats, createProvider } = counting(provider)
  return {
    db,
    createProvider,
    dict,
    now: () => 1_700_000_000_000,
    ...extra,
    // 「关于我」默认空：没填的用户是大多数，user 消息要和以前逐字相同
    aboutMe: extra.aboutMe ?? (() => ''),
    // 最近收藏的词默认空：生词本是空的，user 消息和以前逐字相同
    recentVocab: extra.recentVocab ?? (() => []),
    stats,
  }
}

/** 把一条流收完，顺手记下分片数 */
async function drain(stream: AsyncIterable<string>): Promise<{ text: string; chunks: number }> {
  let text = ''
  let chunks = 0
  for await (const c of stream) {
    text += c
    chunks++
  }
  return { text, chunks }
}

const WENT: ExplainInput = {
  term: 'went',
  kind: 'word',
  videoId: 'UF8uR6Z6KLc',
  videoTitle: '乔布斯斯坦福演讲',
  context: 'I went to see him.',
}

describe('startExplain —— 缓存命中', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-svc-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('第一次要调模型，讲解入库', async () => {
    const d = deps(db)
    const start = startExplain(d, WENT)

    expect(start.source).toBe('model')
    const { text, chunks } = await drain(start.stream)

    // 真的是一片片来的（不是收完才给）
    expect(chunks).toBeGreaterThan(1)
    expect(text.length).toBeGreaterThan(0)

    const row = getExplain(db, 'go', 'word', PROMPT_VERSION)
    expect(row?.text).toBe(text)
    expect(row?.term).toBe('go')
    expect(row?.videoTitle).toBe('乔布斯斯坦福演讲')
    expect(row?.context).toBe('I went to see him.')
    expect(row?.promptVersion).toBe(PROMPT_VERSION)
    expect(row?.createdAt).toBe(1_700_000_000_000)
  })

  /**
   * ⚠️ 阳性对照在后半截。
   * 只有"命中时 streams === 0"这一半的话，provider 根本没接上时也是绿的。
   */
  it('命中缓存一次都不调模型；refresh 时真的会调（阳性对照）', async () => {
    const first = deps(db)
    await drain(startExplain(first, WENT).stream)
    expect(first.stats.streams).toBe(1)

    const second = deps(db)
    const hit = startExplain(second, WENT)
    expect(hit.source).toBe('cache')
    await drain(hit.stream)
    expect(second.stats.streams).toBe(0)
    // 连 provider 都没建（没配 key 的人也要能看自己已经生成过的讲解）
    expect(second.stats.created).toBe(0)

    const third = deps(db)
    const again = startExplain(third, { ...WENT, refresh: true })
    expect(again.source).toBe('model')
    await drain(again.stream)
    expect(third.stats.streams).toBe(1)
  })

  it('命中时一次给完，并带上"这篇是哪个视频生成的"', async () => {
    await drain(startExplain(deps(db), WENT).stream)

    const hit = startExplain(deps(db), { ...WENT, videoId: 'other123456', videoTitle: '另一个视频' })
    expect(hit.source).toBe('cache')
    // 缓存里那篇的来源是**生成时**那个视频，不是现在在看的这个（§6.4）
    expect(hit.cached?.videoTitle).toBe('乔布斯斯坦福演讲')
    expect(hit.cached?.context).toBe('I went to see him.')

    const { chunks } = await drain(hit.stream)
    expect(chunks).toBe(1)
  })

  /**
   * Xixi 2026-11-05 补的第 1 点。
   * 版本不一致要调模型并**覆盖**原行——不覆盖的话下次又会按未命中再生成一次，
   * 每次解词都花钱，而且看不出为什么。
   */
  it('prompt_version 不一致：调模型、覆盖原行、仍然一行', async () => {
    putExplain(db, {
      key: 'go',
      kind: 'word',
      term: 'go',
      videoId: null,
      videoTitle: null,
      context: null,
      provider: 'openai-compatible',
      model: 'gpt-4o',
      promptVersion: PROMPT_VERSION + 1, // 比当前版本新/旧都一样：不一致就是不一致
      text: '上一个版本的骨架生成的讲解',
      createdAt: 1,
    })

    const d = deps(db)
    const start = startExplain(d, WENT)
    expect(start.source).toBe('model')
    const { text } = await drain(start.stream)

    expect(d.stats.streams).toBe(1)
    expect(countExplains(db)).toBe(1)
    const row = getExplain(db, 'go', 'word', PROMPT_VERSION)
    expect(row?.promptVersion).toBe(PROMPT_VERSION)
    expect(row?.text).toBe(text)
    expect(row?.text).not.toContain('上一个版本')
  })

  /** 「重新解词」= 覆盖，不是插一条（Xixi 2026-11-05 补的第 3 点） */
  it('重新解词之后库里仍然一行，内容是新的', async () => {
    await drain(startExplain(deps(db), WENT).stream)
    const before = getExplain(db, 'go', 'word', PROMPT_VERSION)

    const d = deps(db, new FakeLlmProvider('ok', { chunks: ['重新', '生成', '的讲解'] }))
    const again = startExplain(d, { ...WENT, refresh: true, videoTitle: '新视频' })
    const { text } = await drain(again.stream)

    expect(countExplains(db)).toBe(1)
    const after = getExplain(db, 'go', 'word', PROMPT_VERSION)
    expect(text).toBe('重新生成的讲解')
    expect(after?.text).toBe('重新生成的讲解')
    expect(after?.text).not.toBe(before?.text)
    expect(after?.videoTitle).toBe('新视频')
  })
})

describe('startExplain —— 折叠与主语', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-fold-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /**
   * ⚠️ §6.4 ④ 那条用例（Xixi 2026-11-05 补的第 1 点）。
   *
   * went 生成之后查 goes **命中同一条**，而界面那一行显示的是
   * **goes 对应的关系**（第三人称单数），不是生成时那个 went 的关系。
   * 关系是现算的、不入库——存进去就会从 goes 进来时显示成"过去式"。
   */
  it('went 生成后查 goes 命中同一条，关系按本次查的词形算', async () => {
    const first = deps(db)
    const start = startExplain(first, WENT)
    expect(start.folded).toEqual({ from: 'went', to: 'go', kind: 'p', kindLabel: '过去式' })
    await drain(start.stream)

    const second = deps(db)
    const hit = startExplain(second, { ...WENT, term: 'goes' })

    expect(hit.source).toBe('cache')
    expect(hit.key).toBe('go')
    expect(second.stats.streams).toBe(0)
    // ⚠️ 这一行就是「你查的是 goes（go 的第三人称单数）」的数据来源
    expect(hit.folded).toEqual({ from: 'goes', to: 'go', kind: '3', kindLabel: '第三人称单数' })
    expect(countExplains(db)).toBe(1)
  })

  it('发给模型的是原型：讲解里出现 go，不出现 went', async () => {
    const start = startExplain(deps(db), WENT)
    expect(start.term).toBe('go')

    const { text } = await drain(start.stream)
    // 假替身会把收到的词原样编进讲解（fakeExplainText），所以这一条
    // 正面证明了"模型收到的是原型"——不是只证明我们算出了原型
    expect(text).toContain('go')
    expect(text).not.toContain('went')
  })

  it('saw 自己是词条：讲解挂在 saw 上，和 see 各一条', async () => {
    await drain(startExplain(deps(db), { term: 'saw', kind: 'word' }).stream)
    await drain(startExplain(deps(db), { term: 'see', kind: 'word' }).stream)

    expect(countExplains(db)).toBe(2)
    expect(getExplain(db, 'saw', 'word', PROMPT_VERSION)?.term).toBe('saw')
    expect(getExplain(db, 'see', 'word', PROMPT_VERSION)?.term).toBe('see')
  })

  /** 同一串字面、两种 kind → 两条，各自那套骨架的讲解（§6.4 判据 ①②） */
  it('词组和句子各存一条，互不覆盖', async () => {
    await drain(startExplain(deps(db), { term: 'Let it go', kind: 'phrase' }).stream)
    await drain(startExplain(deps(db), { term: 'Let it go.', kind: 'sentence' }).stream)

    expect(countExplains(db)).toBe(2)
    const phrase = getExplain(db, 'let it go', 'phrase', PROMPT_VERSION)
    const sentence = getExplain(db, 'let it go', 'sentence', PROMPT_VERSION)
    expect(phrase?.text).not.toBe(sentence?.text)
  })

  it('没有词典时不折叠：went 和 go 各一条（已知性质）', async () => {
    const noDict = { dict: null }
    await drain(startExplain(deps(db, undefined, noDict), WENT).stream)
    await drain(startExplain(deps(db, undefined, noDict), { ...WENT, term: 'go' }).stream)

    expect(countExplains(db)).toBe(2)
    expect(getExplain(db, 'went', 'word', PROMPT_VERSION)?.term).toBe('went')
  })
})

describe('startExplain —— 半途而废一律不写缓存（§6.5）', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-abort-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const script: FakeStreamScript = { chunks: ['第一片', '第二片', '第三片', '第四片'] }

  it('取消：已生成的部分拿得到，库里什么都没有', async () => {
    const ac = new AbortController()
    const d = deps(db, new FakeLlmProvider('ok', script))
    const start = startExplain(d, WENT, { signal: ac.signal })

    let got = ''
    let thrown: unknown = null
    try {
      for await (const chunk of start.stream) {
        got += chunk
        if (got.includes('第二片')) ac.abort()
      }
    } catch (e) {
      thrown = e
    }

    // 取消抛的是 AbortError（不是 LlmError）——上层据此转成"已取消"而不是报错
    expect((thrown as Error)?.name).toBe('AbortError')
    expect(thrown).not.toBeInstanceOf(LlmError)
    // 已生成的那部分留着（§6.5：清掉等于把用户刚看到的东西抽走）
    expect(got).toBe('第一片第二片')
    // ⚠️ 但**不入缓存**
    expect(countExplains(db)).toBe(0)
  })

  it('界面把卡片关掉（提前 break 丢弃生成器）：也不写缓存', async () => {
    const d = deps(db, new FakeLlmProvider('ok', script))
    const start = startExplain(d, WENT)

    for await (const chunk of start.stream) {
      expect(chunk).toBe('第一片')
      break
    }

    expect(countExplains(db)).toBe(0)
  })

  it('出错：错原样抛出来，库里什么都没有', async () => {
    const d = deps(db, new FakeLlmProvider('ok', { ...script, errorAfter: 2 }))
    const start = startExplain(d, WENT)

    let got = ''
    await expect(async () => {
      for await (const chunk of start.stream) got += chunk
    }).rejects.toThrow(LlmError)

    expect(got).toBe('第一片第二片')
    expect(countExplains(db)).toBe(0)
  })

  /** 一个字都没产出 = 失败。空讲解进了缓存会一直命中，表现是"永远空白" */
  it('一个字都没产出：报错，不写空行', async () => {
    const d = deps(db, new FakeLlmProvider('bad'))
    const start = startExplain(d, WENT)

    await expect(drain(start.stream)).rejects.toThrow(/没有产出任何内容/)
    expect(countExplains(db)).toBe(0)
  })

  /** #28：首片之前的网络抖动重试一次就成功，而且只写一条 */
  it('首片之前失败会重试一次，成功后只写一条', async () => {
    const d = deps(db, new FakeLlmProvider('flaky'))
    const { text } = await drain(startExplain(d, WENT).stream)

    expect(text.length).toBeGreaterThan(0)
    expect(d.stats.streams).toBe(2)
    expect(countExplains(db)).toBe(1)
  })

  /** 取消之后不许再开一条新流去重试——那是替用户又花一次钱 */
  it('已经取消了就不重试', async () => {
    const ac = new AbortController()
    ac.abort()
    const d = deps(db, new FakeLlmProvider('flaky'))

    await expect(drain(startExplain(d, WENT, { signal: ac.signal }).stream)).rejects.toThrow()
    expect(d.stats.streams).toBe(1)
    expect(countExplains(db)).toBe(0)
  })
})

describe('startExplain —— 没配 key / 输入不合法', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-nokey-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const noKey = (): LlmProvider => {
    throw new LlmError('NO_LLM_KEY', '还没配好 LLM 供应商。')
  }

  it('没配 key 时要生成 → 抛 NO_LLM_KEY', () => {
    expect(() => startExplain({ db, createProvider: noKey, dict, aboutMe: () => '', recentVocab: () => [] }, WENT)).toThrow(LlmError)
  })

  /**
   * ⚠️ 没配 key 也要能看**已经生成过的**讲解。
   * 这正是 lookup-service 那条注释说的坑：先建 provider 再查库的话，
   * 没配 key 的人连自己花钱生成过的东西都打不开，报的还是 NO_LLM_KEY。
   */
  it('没配 key 但命中缓存 → 照样给，一次不碰 provider', async () => {
    await drain(startExplain(deps(db), WENT).stream)

    const hit = startExplain({ db, createProvider: noKey, dict, aboutMe: () => '', recentVocab: () => [] }, WENT)
    expect(hit.source).toBe('cache')
    const { text } = await drain(hit.stream)
    expect(text.length).toBeGreaterThan(0)
  })

  it('空输入 / 太长的输入：抛错，不调模型', () => {
    const d = deps(db)
    expect(() => startExplain(d, { term: '   ', kind: 'word' })).toThrow(/没有选中/)
    expect(() => startExplain(d, { term: 'x'.repeat(401), kind: 'sentence' })).toThrow(/太长/)
    expect(d.stats.created).toBe(0)
  })
})

/**
 * ⚠️⚠️ **提示词的两道闸。**
 *
 * `PROMPT_VERSION` 要靠人记得去加，而"忘了加"的表现是：换上新骨架之后，
 * 用户库里**旧 prompt 生成的**讲解会被当成新版命中，看到的还是老样子，
 * **而且不报错**。所以这里留一道哈希闸：改了提示词文案，这条就红。
 *
 * 它不验文案写得好不好（那只能人看，§7.6），只验"改了没告诉版本号"。
 */
describe('提示词改了就要加版本号', () => {
  it('提示词的哈希没变（变了 → 去 explain-service 看 PROMPT_VERSION）', () => {
    const material = [
      explainSystem('word'),
      explainSystem('phrase'),
      explainSystem('sentence'),
      buildExplainUser({ term: 'go', kind: 'word', context: 'I went to see him.' }),
      buildExplainUser({ term: 'Let it go.', kind: 'sentence', context: '不该被带上' }),
      /*
        v2.1-M4-4：带上「关于我」的两份。上面那两份**不带**，留着是为了同时钉住
        "没填的用户发出去的和以前逐字相同"——那条路走的是另一个分支。
      */
      buildExplainUser({
        term: 'go',
        kind: 'word',
        context: 'I went to see him.',
        aboutMe: '在美国生活，做软件开发',
      }),
      buildExplainUser({ term: 'Let it go.', kind: 'sentence', aboutMe: '在美国生活，做软件开发' }),
      /*
        v2.1-M4-5：带上【视频】【前后】的两份（单词带【原句】，句子不带）。
        不带的话改了这几段的写法哈希照样不变（M4-4 的 F6c 对照证过这个缺口）。
      */
      buildExplainUser({
        term: 'go',
        kind: 'word',
        context: 'I went to see him.',
        videoTitle: 'Steve Jobs 2005 Stanford Commencement Address',
        neighbors: { before: ['b1.', 'b2.'], after: ['a1.', 'a2.'] },
      }),
      buildExplainUser({
        term: 'Let it go.',
        kind: 'sentence',
        context: '不该被带上',
        videoTitle: 'Steve Jobs 2005 Stanford Commencement Address',
        neighbors: { before: ['b1.'], after: ['a1.'] },
      }),
      // v2.1-M4-6：带上【我最近收藏的词】的一份（不带的话改了那段用法说明哈希照样不变）
      buildExplainUser({
        term: 'go',
        kind: 'word',
        recentVocab: ['credential', 'look for', 'acute'],
      }),
    ].join('\u0000')

    const hash = createHash('sha256').update(material).digest('hex').slice(0, 16)
    /*
      v2.1-M4-7：17e851f4c89b6c9f → 5f31db135bea93e2。system 两套都改了（篇幅分档 + 条数下限、第一行模板、
      常见错误不许编、写作要求不进正文、「在这个视频里」挪出 system），user 消息有视频时多一行那一节的指令。
      material 里本来就有"单词带【原句】""句子带【视频】【前后】"那两份，所以新的指令行已经在哈希里。
    */
    /*
      v2.1-M4-7 第二轮后：5f31db135bea93e2 → 0698001eef099eff。简单词改成"基础日常词"、词组不进简单档、
      简单档 20~35 行 + 最多 1 组容易混的词；常见错误"拿不准就不写"；句子第 4 节改由 user 消息每次追加一行
      （material 里那份不带视频的句子 'Let it go.' 带上了「使用场合」那行，带视频的那份带上了「在这个视频里」那行）。
    */
    /*
      v2.1-M4-7 terra 重跑后：0698001eef099eff → f2c3dd33cc291b36。删掉简单档（单词、词组都 60~120 行，Xixi 选 A）；
      收藏词的用法说明加了"只能在「你之前查过」那一处提，不要塞进例句和搭配"（material 里那份带收藏词的盖住了它）。
    */
    expect(hash).toBe('f2c3dd33cc291b36')
    /*
      ⚠️ **M4 内部只加一次。** M4-2 换骨架、M4-4~M4-6 往 user 消息里加
      「关于我」/ 邻近字幕 / 最近收藏的词，每一步都会动提示词文本——
      但它们同属一个**没发布过**的里程碑，没有任何用户见过中间状态。
      所以那几步只更新上面那个哈希，版本停在 2。
      加到 5 的唯一效果是把用户刚生成的讲解反复作废。

      ⚠️⚠️ **M4-4~M4-6 加字段时，上面 material 里要有带上新字段的那一份**
      （2026-11-13 补做 M4-2 破坏验证时发现）。新加的「关于我」/ 邻近字幕 / 收藏词
      在**不传时整段不出现**，不带上的话新文案根本进不了哈希——改了那段文案，
      这道闸照样是绿的（M4-4 的破坏验证第 6 条做过对照：不带时真的不红）。
      M4-4 已补上「关于我」，M4-5 已补上【视频】【前后】，M4-6 已补上【我最近收藏的词】。
      M4-7 的「在这个视频里」指令跟着【原句】/【视频】那两份走，不用另加。
      以后再往 buildExplainUser 加段落，照这个样子在 material 里加一份带它的。
    */
    expect(PROMPT_VERSION).toBe(2)
  })
})

/**
 * ⚠️⚠️ **禁令文案闸（v2.1-M4-2）。**
 *
 * 哈希闸只说"文案变了"，说不出**变掉的是哪一句**。而这几套 system 里有一句
 * 删掉之后**没有任何用例会红**、后果却立刻能在卡片上看见：
 * 音标那条禁令（`IPA_RULE`）。没有它，模型会在讲解开头重复一个主词条音标，
 * 卡片上于是有两个都没标英/美的音标，用户只会觉得"有一个是错的"
 * （Xixi 2026-11-06 看截图 24 发现的那件事，§7.1）。
 *
 * ⚠️ 这道闸**只能证明那句话还在提示词里**，证明不了模型真的听话——
 * "卡片上还有没有第二个音标"只有人看截图才知道（§7.6 / §2.4）。
 * 两件事都要有：这道闸管"规矩没被偷偷删掉"，截图管"模型有没有照做"。
 */
describe('音标禁令在三套提示词里都还在', () => {
  it.each(['word', 'phrase', 'sentence'] as const)('%s 那套带着禁令', (kind) => {
    expect(explainSystem(kind)).toContain(IPA_RULE)
  })

  /** 阳性对照：禁令本身不能是空串，否则上面三条永远绿 */
  it('禁令不是空串', () => {
    expect(IPA_RULE.length).toBeGreaterThan(8)
  })

  /**
   * 放开的那两类**不是**主词条音标，所以要确认提示词里真的写了它们——
   * 只写禁令不写例外的话，模型连 `sought /sɔːt/` 这种有用的也不敢给了
   * （样例里第二行常有，Xixi 2026-11-10 明确要放开）。
   */
  it.each(['word', 'phrase'] as const)('%s 那套写明了不规则变化形式可以给', (kind) => {
    expect(explainSystem(kind)).toContain('不规则变化形式')
    expect(explainSystem(kind)).toContain('AI 生成')
  })
})

/**
 * 重新解词 → 生词本里那份快照跟着更新（v2.1-M3-5 §6.8，Xixi 2026-11-06 定）。
 *
 * `syncVocabExplain` 自己的四条红线在 vocab.test.ts 里逐条钉着。这一组验的是
 * **接线**：这一层到底有没有调它、调的时机对不对（§2.4 的那条——
 * 纯逻辑绿了不等于接上了）。
 *
 * 时机错了全都不报错：
 *   · 不调 → 用户读到新讲解，复习时还是旧的；
 *   · 在循环之前调 / 取消后还调 → 生词本里原本完整的那篇被半截的盖掉。
 */
describe('startExplain —— 同步生词本里的讲解快照', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-sync-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 收藏 `went`（带一篇旧讲解），顺手复习过几轮 */
  function seedVocab(explainText: string | null): number {
    const entry = saveVocab(
      db,
      {
        term: 'went',
        kind: 'word',
        context: 'I went to see him.',
        videoId: null,
        pronunciation: { ipa: null, audioUrl: null, source: null },
        senses: [],
        expressions: [],
        sentence: null,
        ai: null,
        explain: explainText
          ? { text: explainText, model: 'old-model', promptVersion: 1, createdAt: 1 }
          : null,
        createdAt: 1_600_000_000_000,
      },
      1_600_000_000_000,
    )
    db.prepare(
      'UPDATE review_state SET easiness = 2.8, interval_days = 15, repetitions = 3, due_at = ? WHERE vocab_id = ?',
    ).run(1_900_000_000_000, entry.id)
    return entry.id
  }

  const savedExplain = () => findVocabByTerm(db, 'went')?.card.explain ?? null

  it('跑完一篇 → 生词本里那条换成新的（内容和库里那篇一字不差）', async () => {
    seedVocab('旧的那一篇讲解')

    const { text } = await drain(startExplain(deps(db), WENT).stream)

    expect(savedExplain()!.text).toBe(text)
    expect(savedExplain()!.text).not.toBe('旧的那一篇讲解')
    // 和缓存里那一行也要一致：两边同一篇，不是各存各的
    expect(getExplain(db, 'go', 'word', PROMPT_VERSION)!.text).toBe(savedExplain()!.text)
  })

  it('复习进度一个字都不动', async () => {
    const id = seedVocab('旧的那一篇讲解')
    const before = db.prepare('SELECT * FROM review_state WHERE vocab_id = ?').get(id)

    await drain(startExplain(deps(db), WENT).stream)

    expect(db.prepare('SELECT * FROM review_state WHERE vocab_id = ?').get(id)).toEqual(before)
  })

  /** 没收藏过的词解一次 → 生词本里不许凭空多出一条 */
  it('没收藏过这个词 → 生词本仍然是空的', async () => {
    await drain(startExplain(deps(db), WENT).stream)
    expect(listVocab(db)).toHaveLength(0)
  })

  /**
   * ⚠️⚠️ **半途而废不许盖掉生词本里完整的那一篇。**
   *
   * 和"半截讲解不入缓存"（§6.5）同一个位置保证：同步和 `putExplain` 都在
   * for-await **之后**。写在循环前面 / 分片里的表现是：用户点了取消，
   * 生词本里那篇完整讲解被换成断在半截的——而复习时看不出它是断的。
   */
  it('取消 → 缓存不写，生词本里那篇也一个字不变', async () => {
    seedVocab('旧的那一篇讲解')
    const ac = new AbortController()
    const d = deps(db, new FakeLlmProvider('ok', { chunks: ['前半截', '后半截'] }))

    const stream = startExplain(d, WENT, { signal: ac.signal }).stream
    await expect(
      (async () => {
        for await (const _c of stream) ac.abort()
      })(),
    ).rejects.toThrow()

    expect(countExplains(db)).toBe(0)
    expect(savedExplain()!.text).toBe('旧的那一篇讲解')
  })

  it('模型报错 → 生词本里那篇一个字不变', async () => {
    seedVocab('旧的那一篇讲解')
    const d = deps(db, new FakeLlmProvider('auth'))

    await expect(drain(startExplain(d, WENT).stream)).rejects.toThrow()
    expect(savedExplain()!.text).toBe('旧的那一篇讲解')
  })

  /**
   * ⚠️⚠️ 用**用户查的那个词形**去找，不是折叠后的原型（§6.4）。
   *
   * `went` 折到 `go`：缓存那一行的 term 是 `go`，而生词本里存的是 `went`。
   * 拿 `go` 去找的表现是什么都不做、不报错——"重新解词之后生词本里还是旧的"。
   */
  it('词形折叠过也找得到（went 收藏、讲解挂在 go 上）', async () => {
    seedVocab(null)
    expect(startExplain(deps(db), WENT).key).toBe('go')

    await drain(startExplain(deps(db), WENT).stream)
    expect(savedExplain()).not.toBeNull()
  })

  /** 快照里的版本号必须来自这一层，不是界面编的 */
  it('快照带上 model 和 promptVersion', async () => {
    seedVocab(null)
    await drain(startExplain(deps(db), WENT).stream)

    expect(savedExplain()!.promptVersion).toBe(PROMPT_VERSION)
    expect(savedExplain()!.model).toBe(new FakeLlmProvider().model)
  })

  /**
   * 命中缓存那条路**不该**碰生词本：没有新讲解产生，用户看到的就是生词本里
   * 那一篇的同源内容。顺手同步一次虽然无害，但那会让"同步只发生在真生成之后"
   * 这条规矩松掉——松了之后，上面那条"取消不许盖掉"就没有结构保证了。
   */
  it('命中缓存 → 不动生词本（内容不变）', async () => {
    await drain(startExplain(deps(db), WENT).stream)
    seedVocab('手工放进去的那一篇')

    const hit = startExplain(deps(db), WENT)
    expect(hit.source).toBe('cache')
    await drain(hit.stream)

    expect(savedExplain()!.text).toBe('手工放进去的那一篇')
  })

  /**
   * ⚠️ `search_text` 要跟着重算，而且**不许把词典释义丢掉**。
   * 丢了的表现是"重新解词之后，这个词按中文搜不到了"——不报错。
   */
  it('search_text 跟着重算，中文释义还在', async () => {
    seedVocab(null)
    const translations = { went: ['v. 去（go 的过去式）'] }
    const searchDict = {
      lookup: (term: string) => ({
        entries: (translations[term.toLowerCase() as 'went'] ?? []).map((translation) => ({
          translation,
        })),
      }),
    }
    // 先按同一本词典收藏一次，让这一行本来就带着中文释义
    saveVocab(db, findVocabByTerm(db, 'went')!.card, 1_600_000_000_000, searchDict)
    expect(findVocabByTerm(db, 'went')!.searchText).toContain('go 的过去式')

    const { text } = await drain(startExplain(deps(db, undefined, { searchDict }), WENT).stream)

    const got = findVocabByTerm(db, 'went')!
    expect(got.searchText).toContain('go 的过去式')
    expect(got.searchText).toContain(text.slice(0, 8))
  })
})

/**
 * 截断（v2.1-M4-3）：有内容、但没写完。
 *
 * ⚠️ 这一组**故意用真的 `OpenAiCompatibleProvider`**（只把 fetch 换成替身），
 * 不用 FakeLlmProvider 的 `truncateAfter`：后者是"provider 已经判出来了"的样子，
 * 拿它来验等于假设判据和接线都对。这里要证的是从 `finish_reason: length`
 * 一路到"缓存没写、生词本没被盖"中间没有断开的地方。
 */
describe('startExplain —— 写到一半被截断（M4-3）', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-trunc-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 真 provider + 回放一段 SSE 的 fetch。不碰网络 */
  function sseProvider(finishReason: string | null): OpenAiCompatibleProvider {
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
    const parts = [
      frame({ choices: [{ delta: { content: '前半' } }] }),
      frame({ choices: [{ delta: { content: '篇' } }] }),
      ...(finishReason ? [frame({ choices: [{ delta: {}, finish_reason: finishReason }] })] : []),
      'data: [DONE]\n\n',
    ]
    const fetchImpl = async () => {
      const enc = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (const p of parts) c.enqueue(enc.encode(p))
          c.close()
        },
      })
      return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response
    }
    return new OpenAiCompatibleProvider(
      { baseUrl: 'https://example.invalid/v1', model: 'm' },
      'sk-test',
      fetchImpl as unknown as typeof fetch,
    )
  }

  async function collect(d: ExplainDeps) {
    let got = ''
    const outcome = await (async () => {
      for await (const c of startExplain(d, WENT).stream) got += c
    })().then(
      () => null,
      (e: unknown) => e,
    )
    return { got, outcome }
  }

  it('length：半篇交到界面手里，抛 LLM_TRUNCATED，缓存一行都不写', async () => {
    const { got, outcome } = await collect(deps(db, sseProvider('length')))
    expect(got).toBe('前半篇')
    expect(outcome).toMatchObject({ code: 'LLM_TRUNCATED' })
    expect(countExplains(db)).toBe(0)
  })

  it('已收藏的词：生词本里原本完整的那一篇一个字不变', async () => {
    saveVocab(
      db,
      {
        term: 'went',
        kind: 'word',
        context: 'I went to see him.',
        videoId: null,
        pronunciation: { ipa: null, audioUrl: null, source: null },
        senses: [],
        expressions: [],
        sentence: null,
        ai: null,
        explain: { text: '【完整的旧快照】', model: 'old', promptVersion: 1, createdAt: 1 },
        createdAt: 1,
      },
      1,
    )
    await collect(deps(db, sseProvider('content_filter')))
    expect(findVocabByTerm(db, 'went')!.card.explain!.text).toBe('【完整的旧快照】')
    expect(countExplains(db)).toBe(0)
  })

  it('阳性对照：同一条路 finish_reason=stop → 正常入库', async () => {
    const { outcome } = await collect(deps(db, sseProvider('stop')))
    expect(outcome).toBeNull()
    expect(getExplain(db, 'go', 'word', PROMPT_VERSION)!.text).toBe('前半篇')
  })
})

/**
 * M4-2 把上限从 2048 提到 4500，但当时没有任何用例钉住这个数
 * （M4-3 补做破坏验证时发现的）。它和截断防护是一对：上限给足 + 撞上就不入库。
 *
 * v2.1-M4-7 把这个数搬到 `@shared/explain-max-tokens`（对比脚本要用同一个数真调），
 * 于是拆成两条，各钉一件事：
 *   · **值**是 4500 —— 有人改了 shared 里那个数，这条红，逼着回头看 TDD §7.4 的撞上限统计；
 *   · explain-service 发出去的**就是那个常量** —— 有人在这里另写一个字面量，
 *     shared 和产品就漂开了，脚本比出来的结论对产品不再成立。
 * 只留"等于 4500"那一条的话，后一种漂移在 shared 也是 4500 时**一声不响**。
 */
describe('startExplain —— 输出上限', () => {
  it('上限的值是 4500（改它之前先看 TDD §7.4 的撞上限统计）', () => {
    expect(EXPLAIN_MAX_TOKENS).toBe(4500)
  })

  it('发给 provider 的 maxTokens 就是 shared 里那个常量', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-explain-max-'))
    const db = openDb(join(dir, 'test.db'))
    try {
      const seen: number[] = []
      const inner = new FakeLlmProvider()
      const spy: LlmProvider = {
        kind: inner.kind,
        model: inner.model,
        complete: (req) => inner.complete(req),
        stream: (req, opts) => {
          seen.push(req.maxTokens)
          return inner.stream(req, opts)
        },
      }
      await drain(startExplain(deps(db, spy), WENT).stream)
      expect(seen).toEqual([EXPLAIN_MAX_TOKENS])
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /*
    v2.1-M4-7（Xixi 2026-11-28）：推理分支（provider 发 max_completion_tokens 时）上限 6000——推理 token 也算在里面，
    terra 重跑最多用到 4500 的 79%。provider 怎么在两个字段之间选在 llm-token-field.test；这里钉 explain-service 发的值。
  */
  it('推理分支上限的值是 6000（改它之前先看 TDD §7.7 的推理 token 数据）', () => {
    expect(EXPLAIN_REASONING_MAX_TOKENS).toBe(6000)
  })

  it('发给 provider 的 reasoningMaxTokens 就是 shared 里那个常量（maxTokens 仍是 4500 那个）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-explain-rmax-'))
    const db = openDb(join(dir, 'test.db'))
    try {
      const seen: Array<[number, number | undefined]> = []
      const inner = new FakeLlmProvider()
      const spy: LlmProvider = {
        kind: inner.kind,
        model: inner.model,
        complete: (req) => inner.complete(req),
        stream: (req, opts) => {
          seen.push([req.maxTokens, req.reasoningMaxTokens])
          return inner.stream(req, opts)
        },
      }
      await drain(startExplain(deps(db, spy), WENT).stream)
      expect(seen).toEqual([[EXPLAIN_MAX_TOKENS, EXPLAIN_REASONING_MAX_TOKENS]])
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * 「关于我」进请求（v2.1-M4-4，§7.2）。
 *
 * 这一组验**这一层**的三件事：读了没有、是不是每次现读、进没进缓存键。
 * 拼法本身（空值逐字相同、500 字）在 about-me.test.ts；IPC → 设置表 → 这里那条线在 e2e。
 */
describe('startExplain —— 「关于我」', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-aboutme-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 记下每次发给 provider 的 user 消息 */
  function capturing() {
    const users: string[] = []
    const inner = new FakeLlmProvider()
    const provider: LlmProvider = {
      kind: inner.kind,
      model: inner.model,
      complete: (req) => inner.complete(req),
      stream: (req, opts) => {
        users.push(req.user)
        return inner.stream(req, opts)
      },
    }
    return { users, provider }
  }

  it('设置里有内容 → 请求里带上【关于我】', async () => {
    const { users, provider } = capturing()
    await drain(startExplain(deps(db, provider, { aboutMe: () => '在美国生活' }), WENT).stream)
    expect(users).toHaveLength(1)
    expect(users[0]).toContain('【关于我】在美国生活')
  })

  it('每次现读：两次解词之间改了，第二次带的是新的（不用重启）', async () => {
    const { users, provider } = capturing()
    let current = '旧的背景'
    const d = deps(db, provider, { aboutMe: () => current })

    await drain(startExplain(d, WENT).stream)
    current = '新的背景'
    await drain(startExplain(d, WENT).stream) // 命中缓存，不调模型
    await drain(startExplain(d, { ...WENT, refresh: true }).stream)

    expect(users).toHaveLength(2)
    expect(users[0]).toContain('旧的背景')
    expect(users[1]).toContain('新的背景')
  })

  it('⚠️ 不进缓存键：改了「关于我」，同一个词照样命中，一次不调模型', async () => {
    let current = 'A'
    const d = deps(db, undefined, { aboutMe: () => current })
    await drain(startExplain(d, WENT).stream)
    expect(d.stats.streams).toBe(1)

    current = 'B'
    const again = startExplain(d, WENT)
    expect(again.source).toBe('cache')
    await drain(again.stream)
    expect(d.stats.streams).toBe(1)
    // 库里还是一行
    expect(countExplains(db)).toBe(1)
  })

  it('阳性对照：「重新解词」真的调模型，而且带的是新的', async () => {
    const { users, provider } = capturing()
    let current = 'A'
    const d = deps(db, provider, { aboutMe: () => current })
    await drain(startExplain(d, WENT).stream)
    current = 'B'
    const fresh = startExplain(d, { ...WENT, refresh: true })
    expect(fresh.source).toBe('model')
    await drain(fresh.stream)
    expect(users.at(-1)).toContain('【关于我】B')
  })

  it('命中缓存那条路一次都不读「关于我」（它不该影响命中）', async () => {
    let reads = 0
    const d = deps(db, undefined, {
      aboutMe: () => {
        reads++
        return 'A'
      },
    })
    await drain(startExplain(d, WENT).stream)
    expect(reads).toBe(1)
    await drain(startExplain(d, WENT).stream)
    expect(reads).toBe(1)
  })
})

/**
 * 【视频】【前后】进请求（v2.1-M4-5，§7.5）。拼法在 explain-context.test.ts；
 * 这一组验这一层：真的传下去了、而且**不进缓存键**。
 */
describe('startExplain —— 视频标题 + 前后句', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-ctx-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function capturing() {
    const users: string[] = []
    const inner = new FakeLlmProvider()
    const provider: LlmProvider = {
      kind: inner.kind,
      model: inner.model,
      complete: (req) => inner.complete(req),
      stream: (req, opts) => {
        users.push(req.user)
        return inner.stream(req, opts)
      },
    }
    return { users, provider }
  }

  const WITH_CTX: ExplainInput = {
    ...WENT,
    neighbors: { before: ['Before one.', 'Before two.'], after: ['After one.'] },
  }

  it('请求里带上【视频】（入参里本来就有的标题）和【前后】', async () => {
    const { users, provider } = capturing()
    await drain(startExplain(deps(db, provider), WITH_CTX).stream)
    expect(users[0]).toContain('【视频】乔布斯斯坦福演讲')
    expect(users[0]).toContain('【原句】I went to see him.')
    expect(users[0]).toContain('【前后】\n（前）Before one.\n（前）Before two.\n（后）After one.')
  })

  it('⚠️ 前后句不进缓存键：换了前后句，同一个词照样命中，一次不调模型', async () => {
    const d = deps(db)
    await drain(startExplain(d, WITH_CTX).stream)
    const again = startExplain(d, { ...WITH_CTX, neighbors: { before: ['Totally different.'], after: [] } })
    expect(again.source).toBe('cache')
    await drain(again.stream)
    expect(d.stats.streams).toBe(1)
    expect(countExplains(db)).toBe(1)
  })

  it('前后句不入库：库里那一行只有标题和原句', async () => {
    await drain(startExplain(deps(db), WITH_CTX).stream)
    const row = db.prepare('SELECT * FROM ai_explains').get() as Record<string, unknown>
    expect(JSON.stringify(row)).not.toContain('Before one.')
    expect(row.video_title).toBe('乔布斯斯坦福演讲')
    expect(row.context).toBe('I went to see him.')
  })
})

/**
 * 【我最近收藏的词】进请求（v2.1-M4-6，§7.3）。拼法 / 取词规则在 recent-vocab.test.ts；
 * 这一组验这一层：排除了哪两个、每次现读、不进缓存键、命中缓存不读。
 */
describe('startExplain —— 最近收藏的词', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-recent-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function capturing() {
    const users: string[] = []
    const inner = new FakeLlmProvider()
    const provider: LlmProvider = {
      kind: inner.kind,
      model: inner.model,
      complete: (req) => inner.complete(req),
      stream: (req, opts) => {
        users.push(req.user)
        return inner.stream(req, opts)
      },
    }
    return { users, provider }
  }

  it('请求里带上收藏词；排除的是用户查的原样和折叠后的原型', async () => {
    const { users, provider } = capturing()
    const asked: Array<readonly string[]> = []
    const d = deps(db, provider, {
      recentVocab: (exclude) => {
        asked.push(exclude)
        return ['credential', 'seek']
      },
    })
    await drain(startExplain(d, WENT).stream)
    expect(users[0]).toContain('【我最近收藏的词】credential, seek')
    expect(users[0]).toContain('你之前查过 X，正好可以对比')
    // went 折叠到 go：两个都要排除
    expect(asked).toEqual([['went', 'go']])
  })

  it('每次现读：两次解词之间收藏了新词，第二次带的是新列表', async () => {
    const { users, provider } = capturing()
    let list = ['credential']
    const d = deps(db, provider, { recentVocab: () => list })
    await drain(startExplain(d, WENT).stream)
    list = ['seek', 'credential']
    await drain(startExplain(d, { ...WENT, refresh: true }).stream)
    expect(users[0]).toContain('【我最近收藏的词】credential')
    expect(users[1]).toContain('【我最近收藏的词】seek, credential')
  })

  it('⚠️ 不进缓存键：收藏了新词，同一个词照样命中，一次不调模型', async () => {
    let list = ['credential']
    const d = deps(db, undefined, { recentVocab: () => list })
    await drain(startExplain(d, WENT).stream)
    list = ['seek', 'credential']
    const again = startExplain(d, WENT)
    expect(again.source).toBe('cache')
    await drain(again.stream)
    expect(d.stats.streams).toBe(1)
  })

  it('命中缓存那条路一次都不读收藏词', async () => {
    let reads = 0
    const d = deps(db, undefined, {
      recentVocab: () => {
        reads++
        return ['credential']
      },
    })
    await drain(startExplain(d, WENT).stream)
    await drain(startExplain(d, WENT).stream)
    expect(reads).toBe(1)
  })
})
