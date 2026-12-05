import { lookupKey } from '@shared/lookup'
import { describe, expect, it } from 'vitest'
import { ABOUT_ME_SAMPLE, CASES, RECENT_VOCAB } from '../../scripts/m4-7-cases'
import {
  ABOUT_ME_ECHO_CHARS,
  BUDGET_CAP_USD,
  BudgetGuard,
  MODELS,
  WORST_INPUT_FLOOR,
  costUsd,
  estimateInputTokens,
  excludeCurrent,
  isDone,
  machineCheck,
  pairFile,
  parseRawSse,
  pieceFile,
  planBudget,
  priceOf,
  redact,
  renderPairMd,
  renderPieceMd,
  renderSummaryMd,
  slugOf,
  upsertRecord,
  withUsage,
  INSTRUCTION_ECHO_CHARS,
  attemptsText,
  instructionTextOf,
  statsOf,
  type PieceRecord,
  type PlannedPiece,
  type Summary,
} from '../../scripts/m4-7-lib'

/**
 * M4-7 对比脚本的纯逻辑（TDD §7.4a 三「离线自检」）。
 *
 * 真调那一段 Claude 不跑（红线 ③），所以脚本里**会花钱、会判错**的那几件都在这里离线钉住：
 * 上限算得对不对、usage 读不读得到、机检会不会漏报 / 误报、summary 长什么样。
 */

const MAX = 4500

const allPieces = (inputEstimate = 1500): PlannedPiece[] =>
  MODELS.flatMap(({ model }) => CASES.map((c) => ({ model, caseId: c.id, inputEstimate })))

describe('价目与上限', () => {
  it('5 个模型、上限 $1.5（Xixi 2026-11-25 从 $1 放宽）', () => {
    expect(MODELS.map((m) => m.model)).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4.1-mini',
      'gpt-5.6-luna',
      'gpt-5.6-terra',
    ])
    expect(BUDGET_CAP_USD).toBe(1.5)
  })

  it('40 篇的常规 / 最坏和 TDD §7.4a 算的一致（$0.571 / $0.998）', () => {
    const plan = planBudget(allPieces(), MAX)
    expect(plan.typicalUsd).toBeCloseTo(0.571, 4)
    expect(plan.worstUsd).toBeCloseTo(0.9984, 4)
    expect(plan.rows.find((r) => r.model === 'gpt-4o')!.worstUsd).toBeCloseTo(0.4, 6)
    expect(plan.rows.find((r) => r.model === 'gpt-5.6-terra')!.worstUsd).toBeCloseTo(0.464, 6)
    expect(plan.ok).toBe(true)
    expect(plan.overByUsd).toBe(0)
  })

  it('推理型模型（luna / terra）最坏按推理分支上限 6000 算，其余仍 4500（v2.1-M4-7）', () => {
    const terra = planBudget([{ model: 'gpt-5.6-terra', caseId: 1, inputEstimate: 1500 }], MAX, 0, BUDGET_CAP_USD, 6000)
    expect(terra.worstUsd).toBeCloseTo(costUsd(priceOf('gpt-5.6-terra'), WORST_INPUT_FLOOR, 6000), 9)
    const o4 = planBudget([{ model: 'gpt-4o', caseId: 1, inputEstimate: 1500 }], MAX, 0, BUDGET_CAP_USD, 6000)
    expect(o4.worstUsd).toBeCloseTo(costUsd(priceOf('gpt-4o'), WORST_INPUT_FLOOR, MAX), 9)
    // terra 8 篇：8 × (2000 × $2 + 6000 × $12) / 1e6 = $0.608
    const terra8 = planBudget(CASES.map((c) => ({ model: 'gpt-5.6-terra', caseId: c.id, inputEstimate: 1500 })), MAX, 0, BUDGET_CAP_USD, 6000)
    expect(terra8.worstUsd).toBeCloseTo(0.608, 6)
  })

  it('最坏情况的输入取 2,000 和实际估值的大者（估值更大时不许按 2,000 算低）', () => {
    const low = planBudget([{ model: 'gpt-4o', caseId: 1, inputEstimate: 1200 }], MAX)
    const high = planBudget([{ model: 'gpt-4o', caseId: 1, inputEstimate: 3000 }], MAX)
    expect(low.worstUsd).toBeCloseTo(costUsd(priceOf('gpt-4o'), WORST_INPUT_FLOOR, MAX), 9)
    expect(high.worstUsd).toBeCloseTo(costUsd(priceOf('gpt-4o'), 3000, MAX), 9)
  })

  it('超了就不 ok，并说清超多少（续跑时已花的也算进去）', () => {
    const plan = planBudget(allPieces(), MAX, 0.6)
    expect(plan.ok).toBe(false)
    expect(plan.overByUsd).toBeCloseTo(0.6 + 0.9984 - 1.5, 4)
  })

  it('估输入 token 往高了估：汉字按 1 个、ASCII 按 1/3 个', () => {
    expect(estimateInputTokens('', '')).toBe(16)
    expect(estimateInputTokens('汉字汉字', 'abcabc')).toBe(16 + 4 + 2)
  })

  it('跑的过程中的第二道闸：已花 + 在飞的预留 + 这一篇，超了就不发', () => {
    const g = new BudgetGuard(0, 1)
    expect(g.reserve(0.4)).toBe(true)
    expect(g.reserve(0.4)).toBe(true)
    expect(g.reserve(0.4)).toBe(false) // 0.8 已预留，再来 0.4 就超
    g.settle(0.4, 0.05) // 一篇跑完：退掉预留、记上实际
    expect(g.spentUsd).toBeCloseTo(0.05, 9)
    expect(g.reserve(0.4)).toBe(true) // 0.05 + 0.4 + 0.4 ≤ 1
  })
})

describe('withUsage —— 唯一偏离产品请求的一处（只在脚本里）', () => {
  const product = JSON.stringify({
    model: 'gpt-4o',
    max_tokens: MAX,
    stream: true,
    messages: [{ role: 'system', content: 's' }],
  })

  it('只多一个 stream_options.include_usage，其余字段原样', () => {
    const out = JSON.parse(withUsage(product)) as Record<string, unknown>
    expect(out.stream_options).toEqual({ include_usage: true })
    const { stream_options: _, ...rest } = out
    expect(rest).toEqual(JSON.parse(product))
  })

  it('不是流式请求 / 不是 JSON：原样返回', () => {
    const nonStream = JSON.stringify({ model: 'gpt-4o', messages: [] })
    expect(withUsage(nonStream)).toBe(nonStream)
    expect(withUsage('not json')).toBe('not json')
  })
})

describe('parseRawSse —— 旁路读 finish_reason 和 usage', () => {
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`

  it('usage 那一片排在 finish_reason 之后：两样都拿得到，finish_reason 不被冲掉', () => {
    const raw = parseRawSse(
      sse({ choices: [{ delta: { content: '一' } }] }) +
        sse({ choices: [{ delta: {}, finish_reason: 'length' }] }) +
        sse({
          choices: [],
          usage: { prompt_tokens: 1800, completion_tokens: 4500, completion_tokens_details: { reasoning_tokens: 1200 } },
        }) +
        'data: [DONE]\n\n',
    )
    expect(raw.finishReason).toBe('length')
    expect(raw.usage).toEqual({ promptTokens: 1800, completionTokens: 4500, reasoningTokens: 1200 })
    expect(raw.sawDone).toBe(true)
    expect(raw.payloads).toBe(4)
  })

  it('没有 reasoning_tokens 就是 null；没有 usage 就是 null', () => {
    expect(parseRawSse(sse({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } })).usage).toEqual({
      promptTokens: 1,
      completionTokens: 2,
      reasoningTokens: null,
    })
    const none = parseRawSse(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }))
    expect(none.usage).toBeNull()
    expect(none.finishReason).toBe('stop')
    expect(none.sawDone).toBe(false)
  })

  it('认不出来的载荷跳过，不抛', () => {
    expect(parseRawSse('data: 不是 JSON\n\n: ping\n\n').finishReason).toBeNull()
  })
})

describe('redact', () => {
  it('key 原样出现、或长得像 key 的片段，一律抹掉', () => {
    const key = 'sk-proj-ABCDEFGH12345678'
    expect(redact(`bad key ${key} here`, key)).toBe('bad key <redacted> here')
    expect(redact('Incorrect API key provided: sk-abcdefghijk')).not.toContain('sk-abcdefghijk')
  })
})

describe('用例数据', () => {
  it('8 个用例，编号 1~8，和 TDD §7.4a 的表一致', () => {
    expect(CASES.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(CASES.map((c) => c.kind)).toEqual([
      'word',
      'word',
      'word',
      'word',
      'phrase',
      'phrase',
      'sentence',
      'sentence',
    ])
    // college：15~25 → 20~35 → terra 重跑后删掉简单档，和别的词一样 60~120（Xixi 2026-11-28 选 A）
    expect(CASES.every((c) => c.lengthRange[0] === 60 && c.lengthRange[1] === 120)).toBe(true)
  })

  it('只有用例 3 是搜索框查的，而且三样都不带；其余都带标题、原句和前后各 2 句', () => {
    for (const c of CASES) {
      if (c.id === 3) {
        expect(c.source).toBe('search')
        expect(c.videoTitle ?? c.context ?? c.neighbors).toBeUndefined()
      } else {
        expect(c.source).toBe('video')
        expect(c.videoTitle).toBeTruthy()
        expect(c.context).toBeTruthy()
        expect(c.neighbors?.before).toHaveLength(2)
        expect(c.neighbors?.after).toHaveLength(2)
      }
    }
  })

  it('收藏词固定 20 个、不重复，刻意放的几个能联系的都在', () => {
    expect(RECENT_VOCAB).toHaveLength(20)
    expect(new Set(RECENT_VOCAB.map(lookupKey)).size).toBe(20)
    for (const w of ['discount', 'chronic', 'severe', 'qualification']) expect(RECENT_VOCAB).toContain(w)
  })

  it('「关于我」样例长度在产品上限（500 字）以内', () => {
    expect(Array.from(ABOUT_ME_SAMPLE).length).toBeLessThanOrEqual(500)
  })
})

describe('excludeCurrent —— 照产品的口径排除当前词', () => {
  it('比较走 lookupKey：大小写、空白、两端标点都不算差别', () => {
    expect(excludeCurrent(['Special', 'discount', 'chronic'], 'special')).toEqual(['discount', 'chronic'])
    expect(excludeCurrent(['domain  knowledge.', 'x'], 'Domain knowledge')).toEqual(['x'])
  })

  it('当前词不在列表里时原样返回', () => {
    expect(excludeCurrent(RECENT_VOCAB, 'acute')).toEqual([...RECENT_VOCAB])
  })
})

describe('machineCheck', () => {
  const ctx = { aboutMe: ABOUT_ME_SAMPLE, recentVocab: ['discount', 'chronic', 'rely on'] }
  const video = { term: 'special', kind: 'word' as const, source: 'video' as const, lengthRange: [3, 6] as const }
  const search = { ...video, source: 'search' as const }
  const body = (n: number) => Array.from({ length: n }, (_, i) => `第 ${i + 1} 行`).join('\n')

  it('长度按非空行数算，两端都含', () => {
    expect(machineCheck(body(3), video, ctx).lengthOk).toBe(true) // 没有「在这个视频里」也不影响长度
    expect(machineCheck(body(6), video, ctx).lengthOk).toBe(true)
    expect(machineCheck(`${body(3)}\n\n\n`, video, ctx).lines).toBe(3)
    expect(machineCheck(body(3), video, ctx).flags).not.toContain('长度 3 行（应 3~6）')
    expect(machineCheck(body(7), video, ctx).lengthOk).toBe(false)
    expect(machineCheck(body(2), video, ctx).flags).toContain('长度 2 行（应 3~6）')
  })

  it('「在这个视频里」：带编号 / 粗体 / emoji 的小标题都认得', () => {
    for (const heading of ['**在这个视频里**', '8. **在这个视频里**', '📺 在这个视频里', '**8. 在这个视频里**']) {
      const c = machineCheck(`${body(3)}\n${heading}\n博主说的是午餐特价`, video, ctx)
      expect(c.videoSection).toBe(true)
      expect(c.videoSectionOk).toBe(true)
    }
  })

  it('视频里查的没写那一节 → 标出来；搜索框查的写了 → 也标出来', () => {
    expect(machineCheck(body(4), video, ctx).flags).toContain('缺「在这个视频里」')
    const s = machineCheck(`${body(3)}\n**在这个视频里**`, search, ctx)
    expect(s.videoSectionOk).toBe(false)
    expect(s.flags).toContain('不该有「在这个视频里」却写了')
    // 阳性对照：搜索框查的没写 → 没有这条标记
    expect(machineCheck(body(4), search, ctx).flags).toEqual([])
  })

  it('Markdown 表格的分隔行会被标出来，普通的破折号不会', () => {
    expect(machineCheck(`${body(3)}\n| a | b |\n| --- | --- |\n| 1 | 2 |`, video, ctx).table).toBe(true)
    expect(machineCheck(`${body(3)}\nspecial —— 特别的 —— ⭐⭐⭐`, video, ctx).table).toBe(false)
  })

  it('前 3 行的主词条音标：词条后紧跟 /…/、或一行以 /…/ 开头，都标', () => {
    expect(machineCheck('**special** /ˈspeʃəl/ adj.\n核心感觉', video, ctx).mainIpa).toContain('/ˈspeʃəl/')
    expect(machineCheck('special adj.\n/ˈspeʃəl/\n核心感觉', video, ctx).mainIpa).toContain('/ˈspeʃəl/')
    expect(machineCheck('special adj.\n美式音标：/ˈspeʃəl/', video, ctx).flags).toContain('前 3 行有主词条音标')
  })

  it('阳性对照：不规则变化形式、逐词音标、第 4 行以后的音标，都不算主词条音标', () => {
    const cred = { ...video, term: 'credential' }
    expect(machineCheck('credential n.\n复数 credentials /krəˈden.ʃəlz/（AI 生成）', cred, ctx).mainIpa).toBeNull()
    const dk = { ...video, term: 'domain knowledge', kind: 'phrase' as const }
    expect(machineCheck('domain knowledge n.\ndomain /doʊˈmeɪn/\nknowledge /ˈnɑːlɪdʒ/', dk, ctx).mainIpa).toBeNull()
    expect(machineCheck('special adj.\n第二行\n第三行\n/ˈspeʃəl/', video, ctx).mainIpa).toBeNull()
  })

  it('句子类不查主词条音标（整句没有主词条，美式发音那一节本来就给难词音标）', () => {
    const s = { term: 'you can x', kind: 'sentence' as const, source: 'video' as const, lengthRange: [1, 99] as const }
    expect(machineCheck('/juː/ 开头\n在这个视频里', s, ctx).mainIpa).toBeNull()
  })

  it(`复述「关于我」：连续 ${ABOUT_ME_ECHO_CHARS} 个字重合才标，并报出整段重合的部分`, () => {
    const echo = machineCheck(`${body(3)}\n你说你在一家公司做产品运营，平时主要靠看美国的视频`, video, ctx)
    expect(echo.aboutMeEcho).toBe('在一家公司做产品运营，平时主要靠看美国的')
    expect(echo.flags).toContain('复述「关于我」')
    // 11 个字重合不标
    const eleven = Array.from(ABOUT_ME_SAMPLE).slice(0, ABOUT_ME_ECHO_CHARS - 1).join('')
    expect(machineCheck(`${body(3)}\n${eleven}`, video, ctx).aboutMeEcho).toBeNull()
  })

  it('提到了哪些收藏词（变形也算，单词边界不误命中），以及有没有「你之前查过」', () => {
    const c = machineCheck(`你之前查过 discount，正好可以对比\nIt was discounted.\nrelying on`, video, ctx)
    expect(c.recentMentioned).toEqual(['discount'])
    expect(c.recentLead).toBe(true)
    expect(machineCheck('nondiscount chronically', video, ctx).recentMentioned).toEqual(['chronic'])
  })
})

// ---------------------------------------------------------------------------
// summary / 逐篇 / 并排
// ---------------------------------------------------------------------------

function rec(model: string, caseId: number, over: Partial<PieceRecord> = {}): PieceRecord {
  const spec = CASES.find((c) => c.id === caseId)!
  const text = over.text ?? `${spec.term}\n**在这个视频里**\n${model} 写的第 ${caseId} 篇`
  return {
    model,
    caseId,
    term: spec.term,
    kind: spec.kind,
    status: 'ok',
    httpStatus: 200,
    errorCode: null,
    errorMessage: null,
    finishReason: 'stop',
    usage: { promptTokens: 1500, completionTokens: 2000, reasoningTokens: null },
    firstChunkMs: 1200,
    totalMs: 30_000,
    costUsd: 0.01,
    costBasis: 'usage',
    text,
    checks: machineCheck(text, spec, { aboutMe: ABOUT_ME_SAMPLE, recentVocab: RECENT_VOCAB }),
    file: pieceFile(model, spec),
    at: '2026-11-26T00:00:00.000Z',
    ...over,
  }
}

function summaryOf(records: PieceRecord[]): Summary {
  return {
    version: 1,
    meta: {
      createdAt: '2026-11-26T00:00:00.000Z',
      promptVersion: 2,
      systemHash: 'abc',
      maxTokens: MAX,
      capUsd: 1.5,
      pricesSource: 'x',
      pricesCheckedAt: '2026-11-25',
      aboutMe: ABOUT_ME_SAMPLE,
      recentVocab: RECENT_VOCAB,
      cases: CASES,
    },
    records,
  }
}

describe('续跑', () => {
  it('拿到正文的（写完 / 截断）算做完，报错的要重跑', () => {
    expect(isDone(rec('gpt-4o', 1))).toBe(true)
    expect(isDone(rec('gpt-4o', 1, { status: 'truncated' }))).toBe(true)
    expect(isDone(rec('gpt-4o', 1, { status: 'error' }))).toBe(false)
  })

  it('同一个（模型, 用例）只留最新的一条', () => {
    const old = rec('gpt-4o', 1, { status: 'error' })
    const out = upsertRecord([old, rec('gpt-4o', 2)], rec('gpt-4o', 1))
    expect(out).toHaveLength(2)
    expect(out.find((r) => r.caseId === 1)!.status).toBe('ok')
  })
})

describe('文件名', () => {
  it('slug 只留小写字母数字和连字符，撇号直接去掉', () => {
    expect(slugOf("you can't add a free soda to a carry out order")).toBe('you-cant-add-a-free-soda-to-a-carry-out')
    expect(slugOf('domain knowledge')).toBe('domain-knowledge')
    expect(pieceFile('gpt-4o', CASES[0])).toBe('gpt-4o/1-special.md')
    expect(pairFile(CASES[4])).toBe('pair/5-domain-knowledge.md')
  })
})

describe('renderSummaryMd', () => {
  const records = [
    ...CASES.map((c) => rec('gpt-4o', c.id)),
    ...CASES.map((c) => rec('gpt-5.6-luna', c.id)),
    rec('gpt-5.6-terra', 1, {
      status: 'error',
      httpStatus: 400,
      errorCode: 'LLM_BAD_REQUEST',
      errorMessage: "Unsupported parameter: 'max_tokens'",
      usage: null,
      costUsd: 0,
      costBasis: 'none',
      text: '',
    }),
    rec('gpt-4o-mini', 2, { status: 'truncated', finishReason: 'length' }),
  ]

  it('没有 --pick：机检总表（每个模型一行）、每个模型的统计、报错明细，没有「候选并排」', () => {
    const md = renderSummaryMd(summaryOf(records))
    expect(md).not.toContain('候选并排')
    expect(md).toContain('## 机检总表')
    expect(md).toMatch(/^\| gpt-4o \|/m)
    expect(md).toMatch(/^\| gpt-5\.6-terra \| ❌ 400 \|/m)
    expect(md).toContain('## 报错明细')
    expect(md).toContain("Unsupported parameter: 'max_tokens'")
    // 撞上限的那篇在总表里有 ✂️，统计里撞上限 = 1
    expect(md).toMatch(/^\| gpt-4o-mini \| （没跑） \| \d+ 行 ✂️/m)
    expect(md).toMatch(/^\| gpt-4o-mini \| 1 \| 0 \| 1 \|/m)
  })

  it('--pick 两个：最前面加「候选并排」，每个用例一行、两个候选各占一列，带正文链接', () => {
    const md = renderSummaryMd(summaryOf(records), ['gpt-4o', 'gpt-5.6-luna'])
    const head = md.indexOf('## 候选并排')
    expect(head).toBeGreaterThan(0)
    expect(head).toBeLessThan(md.indexOf('## 机检总表'))
    expect(md).toContain('| # | 词条 | gpt-4o | gpt-5.6-luna |')
    for (const c of CASES) {
      expect(md).toContain(`[正文](${pieceFile('gpt-4o', c)})`)
      expect(md).toContain(`[正文](${pieceFile('gpt-5.6-luna', c)})`)
    }
    const rows = md.split('\n').filter((l) => /^\| \d \| /.test(l))
    expect(rows.slice(0, CASES.length).map((l) => l.split(' | ')[0])).toEqual(CASES.map((c) => `| ${c.id}`))
  })
})

describe('逐篇 / 并排', () => {
  it('逐篇：记录 + 人读清单 + 正文；搜索框那篇的清单写的是"不该有"', () => {
    const md = renderPieceMd(rec('gpt-4o', 3, { text: 'credential n.\n正文' }), CASES[2])
    expect(md).toContain('## 人读清单')
    expect(md).toContain('- [ ] **没有**「在这个视频里」那一节')
    expect(md).toContain('credential n.\n正文')
  })

  it('并排：两个候选的正文上下放在一起，中间有分隔', () => {
    const md = renderPairMd(CASES[0], rec('gpt-4o', 1, { text: 'A 篇' }), rec('gpt-5.6-luna', 1, { text: 'B 篇' }), [
      'gpt-4o',
      'gpt-5.6-luna',
    ])
    expect(md.indexOf('## gpt-4o')).toBeLessThan(md.indexOf('A 篇'))
    expect(md.indexOf('A 篇')).toBeLessThan(md.indexOf('---\n\n## gpt-5.6-luna'))
    expect(md.indexOf('## gpt-5.6-luna')).toBeLessThan(md.indexOf('B 篇'))
  })
})

describe('换字段重发的记录（v2.1-M4-7 重跑要证 provider 的兜底在真 OpenAI 上发生了）', () => {
  const swapped = rec('gpt-5.6-luna', 1, {
    requests: [
      { tokenField: 'max_tokens', status: 400 },
      { tokenField: 'max_completion_tokens', status: 200 },
    ],
  })

  it('逐篇写出每一次请求用的字段和状态', () => {
    expect(attemptsText(swapped)).toBe('max_tokens → 400，max_completion_tokens → 200')
    expect(renderPieceMd(swapped, CASES[0])).toContain('| 请求 | max_tokens → 400，max_completion_tokens → 200 |')
  })

  it('第一轮的老记录没有这个字段：显示「—」，不报错', () => {
    expect(attemptsText(rec('gpt-4o', 1))).toBe('—')
  })

  it('每个模型统计换过字段的篇数', () => {
    const s = summaryOf([swapped, rec('gpt-5.6-luna', 2, { requests: [{ tokenField: 'max_completion_tokens', status: 200 }] })])
    expect(statsOf(s, 'gpt-5.6-luna').swapped).toBe(1)
  })
})

describe('机检收紧 + 漏指令（v2.1-M4-7 第一轮真调之后）', () => {
  const ctx = { aboutMe: ABOUT_ME_SAMPLE, recentVocab: [] as string[] }
  const video = { term: 'special', kind: 'word' as const, source: 'video' as const, lengthRange: [1, 99] as const }

  it('斜杠里没有音标符号就不算音标（第一轮 4o 的 `**credential /credentials/**` 是误报）', () => {
    const cred = { ...video, term: 'credential' }
    expect(machineCheck('**credential /credentials/**\n核心感觉', cred, ctx).mainIpa).toBeNull()
    // 阳性对照：真音标照样标
    expect(machineCheck('**credential /krəˈden.ʃəl/**', cred, ctx).mainIpa).not.toBeNull()
  })

  it('「在这个视频里」只认小标题：正文里顺口一句不算；`【在这个视频里】` 算写了、但方括号另外标', () => {
    expect(machineCheck('在这个视频里，博主说的是特价。', video, ctx).videoSection).toBe(false)
    expect(machineCheck('**在这个视频里**：博主说的是特价。', video, ctx).videoSection).toBe(true)
    const bracket = machineCheck('【在这个视频里】\n博主说的是特价。', video, ctx)
    expect(bracket.videoSection).toBe(true)
    expect(bracket.flags).toContain('正文里有标记 【在这个视频里】')
  })

  it('正文里的【…】标记：抄出来的输入标记、自造的小标题都标', () => {
    expect(machineCheck('【原句】They had a lunch special.', video, ctx).bracketMarker).toBe('【原句】')
    expect(machineCheck('【视频相关讲解】\n…', video, ctx).bracketMarker).toBe('【视频相关讲解】')
    expect(machineCheck('special —— 特别的', video, ctx).bracketMarker).toBeNull()
  })

  it('写给自己的说明（第一轮实际出现的两句）标出来', () => {
    expect(machineCheck('AI 生成，不给音标。', video, ctx).metaNote).toBe('AI 生成，不给音标。')
    expect(machineCheck('**在这个视频里**\n（无具体视频句子，故不写）', video, ctx).flags).toContain('正文里有写给自己的说明')
    expect(machineCheck('他不给我面子。', video, ctx).metaNote).toBeNull()
  })

  describe('漏了提示词原文', () => {
    const system = [
      '6. **中文母语者常见错误**：想不出真实的错就整节不写，不许为了凑这一节编一个没人会犯的错。',
      '- 原话不标准时，措辞用「这个说法不太自然，更常见的是 X」，不要说成你听错了。',
      '   能画一条轴线就画（acute ←————→ chronic）。',
    ].join('\n')
    const user = '【词条】special\n【前后】\n（前）So on Wednesday I honestly didn\'t feel like cooking at all.\n（有能自然对照的，就用「你之前查过 X」开头，然后真的做一次对比；没有就不提，不许硬凑。）'
    const instructions = instructionTextOf(system, user)
    const check = (text: string) => machineCheck(text, video, { ...ctx, instructions })

    it(`连续 ${INSTRUCTION_ECHO_CHARS} 个字和说明重合 → 标出来，并报出重合的那一段`, () => {
      const c = check('不许为了凑这一节编一个没人会犯的错，所以这节略。')
      expect(c.instructionEcho).toBe('不许为了凑这一节编一个没人会犯的错') // 说明里这句后面是「。」，正文是「，」
      expect(c.flags).toContain('漏了提示词原文')
      // user 消息里的括号说明也算
      expect(check('然后真的做一次对比；没有就不提').instructionEcho).not.toBeNull()
    })

    it('阳性对照：照规定写的措辞（「」里的）、英文例子、字幕数据，都不算漏', () => {
      expect(check('这个说法不太自然，更常见的是 a whole lot of baggage。').instructionEcho).toBeNull()
      expect(check('你之前查过 discount，正好可以对比').instructionEcho).toBeNull()
      expect(check('acute ←————→ chronic').instructionEcho).toBeNull()
      expect(check("So on Wednesday I honestly didn't feel like cooking at all.").instructionEcho).toBeNull()
      expect(check('不许为了凑这一节').instructionEcho).toBeNull() // 不够 12 个字
    })
  })

  it('summary：漏指令计数 + 总表里的 🗒', () => {
    const leaky = rec('gpt-4o', 1, { text: '**special**　adj.\n【原句】They had a lunch special.' })
    const md = renderSummaryMd(summaryOf([leaky]))
    expect(statsOf(summaryOf([leaky]), 'gpt-4o').leak).toBe(1)
    expect(md).toMatch(/^\| gpt-4o \| \d+ 行 [^|]*🗒/m)
  })
})

describe('首字节（v2.1-M4-7 第二轮后加：看推理期间 OpenAI 发不发字节）', () => {
  it('逐篇写出首字节 / 首片 / 总用时；每个模型统计首字节中位数', () => {
    const r = rec('gpt-5.6-terra', 1, { firstByteMs: 800, firstChunkMs: 15_900 })
    expect(renderPieceMd(r, CASES[0])).toContain('| 首字节 / 首片 / 总用时 | 0.8s / 15.9s / 30.0s |')
    const s = summaryOf([r, rec('gpt-5.6-terra', 2, { firstByteMs: 1_200 })])
    expect(statsOf(s, 'gpt-5.6-terra').firstByteMedianMs).toBe(1_000)
  })

  it('老记录没有这个字段：显示「—」，中位数是 null', () => {
    const old = rec('gpt-4o', 1)
    expect(renderPieceMd(old, CASES[0])).toContain('| 首字节 / 首片 / 总用时 | — / 1.2s / 30.0s |')
    expect(statsOf(summaryOf([old]), 'gpt-4o').firstByteMedianMs).toBeNull()
  })
})
