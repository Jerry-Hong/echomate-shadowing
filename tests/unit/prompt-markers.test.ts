import { describe, expect, it } from 'vitest'
import {
  NEIGHBORS_MARKER,
  SCENE_SECTION_HEADING,
  SCENE_SECTION_SENTENCE,
  SECTION_HEADINGS,
  SYSTEM_ONLY_MARKERS,
  TERM_MARKER,
  VIDEO_MARKER,
  VIDEO_SECTION_HEADING,
  VIDEO_SECTION_SENTENCE,
  VIDEO_SECTION_WORD,
  buildExplainUser,
  explainSystem,
  type ExplainUserInput,
} from '../../electron/main/services/llm/prompt'

/**
 * ⚠️⚠️ **标记闸**（v2.1-M4-5，Xixi 2026-11-24 要求）：system 提示词里引用的每个【…】，
 * 在对应的 kind 下必须是 `buildExplainUser` **真的会发出**的标记。
 *
 * ## 为什么要有这道闸
 *
 * M4-2 的骨架写着"结合【视频】【原句】【前后】……没给这三样时整节不写"，
 * 而 user 消息**一个都没发过**（原句发的是「它出现在这句话里：…」）。
 * 照字面执行，模型每一篇都可能跳过「在这个视频里」——替身不读 system，所有用例都是绿的。
 * 同一类错还有一处：system 里提了【我最近收藏的词】，而它要到 M4-6 才会真的发。
 *
 * ## 判据
 *
 *   · system 里的【…】去掉章节标题（`SECTION_HEADINGS`）之后，剩下的都是"输入标记"；
 *   · 每个输入标记要么出现在**该 kind 下字段给全时**的 user 消息里，
 *     要么登记在 `SYSTEM_ONLY_MARKERS[kind]` 里、并且登记的那句解释**真的写在该 kind 的 system 里**。
 *
 * ⚠️ 这道闸只管"引用的东西请求里有没有"，**管不到模型有没有照做**
 * （比如「在这个视频里」那一节到底有没有写出来）——那只有 M4-7 真调才看得到（TDD §7.4）。
 */

const KINDS = ['word', 'phrase', 'sentence'] as const

/** 每个字段都给上，看这个 kind 下 user 消息**最多**会发出哪些标记 */
function fullInput(kind: (typeof KINDS)[number]): Required<ExplainUserInput> {
  return {
    term: 'TERM',
    kind,
    context: 'CONTEXT',
    videoTitle: 'TITLE',
    neighbors: { before: ['BEFORE'], after: ['AFTER'] },
    recentVocab: ['RECENT'],
    aboutMe: 'ABOUT',
  }
}

const tokens = (text: string): string[] => [...new Set(text.match(/【[^】]+】/g) ?? [])]

/** 一段 system 文本里引用的输入标记（去掉章节标题）。拆出 text 参数是为了阳性对照能喂一段合成文本 */
function referencedMarkersIn(text: string): string[] {
  const headings = new Set<string>(SECTION_HEADINGS)
  return tokens(text).filter((t) => !headings.has(t))
}

function referencedMarkers(kind: (typeof KINDS)[number]): string[] {
  return referencedMarkersIn(explainSystem(kind))
}

describe('system 里引用的【…】，user 消息真的会发', () => {
  it.each(KINDS)('%s：每个被引用的标记都发得出来（或在 system 里写明了为什么不发）', (kind) => {
    const system = explainSystem(kind)
    const emitted = new Set(tokens(buildExplainUser(fullInput(kind))))
    const exempt = SYSTEM_ONLY_MARKERS[kind] ?? {}

    for (const m of referencedMarkers(kind)) {
      if (emitted.has(m)) continue
      const why = exempt[m]
      expect(
        why,
        `${kind} 的 system 引用了 ${m}，但 user 消息不会发它，也没登记在 SYSTEM_ONLY_MARKERS 里`,
      ).toBeDefined()
      expect(system, `${m} 的解释「${why}」没有写在 ${kind} 的 system 里`).toContain(why)
    }
  })

  /*
    阳性对照：闸不能是空转的。正则写坏了、或者 SECTION_HEADINGS 把真标记也当标题滤掉了，
    "引用的标记"会是空集，上面那条永远绿。
  */
  /*
    阳性对照：闸不能是空转的。正则写坏了、或者 SECTION_HEADINGS 把真标记也当标题滤掉了，
    "引用的标记"会是空集，上面那条永远绿。

    ⚠️ v2.1-M4-7 之前这里用的是"单词 / 词组的 system 真的引用了【视频】【原句】【前后】"。
    那三个标记连同「在这个视频里」的指令一起**挪进了 user 消息**（见下一组），system 不再引用它们，
    所以改成两条：一条喂合成文本证明"提取 + 去标题"本身是好的，一条证明真 system 里确实还有被引用的标记。
  */
  it('阳性对照：提取会认出输入标记、只滤掉登记过的章节标题', () => {
    const text = `${SECTION_HEADINGS[0]}\n结合${VIDEO_MARKER}和${NEIGHBORS_MARKER}写\n${SECTION_HEADINGS[1]}`
    expect(referencedMarkersIn(text)).toEqual([VIDEO_MARKER, NEIGHBORS_MARKER])
  })

  it.each(KINDS)('阳性对照：%s 的 system 真的引用了【词条】（"不要写出【词条】这类标记"那句），而且闸认得出它', (kind) => {
    expect(referencedMarkers(kind)).toContain(TERM_MARKER)
  })

  it('章节标题表里没有过期的条目（过期的条目可能把一个真标记当标题放过去）', () => {
    const all = KINDS.map((k) => explainSystem(k)).join('\n')
    for (const h of SECTION_HEADINGS) expect(all).toContain(h)
  })
})

/**
 * ⚠️⚠️ 「在这个视频里」**只在 user 消息里、只在有视频上下文时**才要求（v2.1-M4-7）。
 *
 * M4-7 第一轮真调：这一节写在 system 骨架里、后面跟一个"没给【原句】时整节不写"，
 * 搜索框查的 credential 3 个模型**全都写了**（4o-mini 还编了一个视频出来）。
 * 改成"有视频才发这行指令"之后，这一组钉住两件事：
 *   · 任何一种 kind 的 system 里都**不许再出现**这个小标题——有人把它改回带条件的写法，这里红；
 *   · user 消息里：有视频上下文 → 有这行指令；没有 → 一个字都没有（搜索框的消息和以前逐字相同）。
 *
 * ⚠️ 这里只能证明"指令发没发"，模型照没照做要重跑看（对比脚本的机检）。
 */
describe('「在这个视频里」：只在 user 消息里、只在有视频时', () => {
  const video = {
    context: 'I never graduated from college.',
    videoTitle: 'Steve Jobs 2005 Stanford Commencement Address',
    neighbors: { before: ['b1.'], after: ['a1.'] },
  }

  it.each(KINDS)('%s 的 system 里没有「在这个视频里」', (kind) => {
    expect(explainSystem(kind)).not.toContain(VIDEO_SECTION_HEADING)
  })

  it.each(['word', 'phrase'] as const)('%s：有原句 → 发单词那行指令；从搜索框查 → 一个字都没有', (kind) => {
    const withVideo = buildExplainUser({ term: 'college', kind, ...video })
    expect(withVideo).toContain(VIDEO_SECTION_WORD)
    expect(withVideo).not.toContain(VIDEO_SECTION_SENTENCE)

    const fromSearch = buildExplainUser({ term: 'college', kind })
    expect(fromSearch).not.toContain(VIDEO_SECTION_HEADING)
  })

  it('单词：判据和原来一样看【原句】——只有标题、没有原句时不发', () => {
    const user = buildExplainUser({ term: 'college', kind: 'word', videoTitle: video.videoTitle })
    expect(user).not.toContain(VIDEO_SECTION_HEADING)
  })

  /*
    v2.1-M4-7 第二轮后改：句子的第 4 节不再"system 写「使用场合」、user 让它改名"（10 篇里 3 篇没改过来），
    改成 user 消息**每次都追加一行**——有视频写「在这个视频里」，没视频写「使用场合」；system 两个名字都不写。
  */
  it('句子：有标题或前后句 → 追加「在这个视频里」那行；都没有 → 追加「使用场合」那行（每次恰好一行）', () => {
    const term = 'I never graduated from college.'
    const cases = [
      { input: { term, kind: 'sentence' as const, ...video }, want: VIDEO_SECTION_SENTENCE, not: SCENE_SECTION_SENTENCE },
      { input: { term, kind: 'sentence' as const, neighbors: video.neighbors }, want: VIDEO_SECTION_SENTENCE, not: SCENE_SECTION_SENTENCE },
      { input: { term, kind: 'sentence' as const, videoTitle: video.videoTitle }, want: VIDEO_SECTION_SENTENCE, not: SCENE_SECTION_SENTENCE },
      { input: { term, kind: 'sentence' as const }, want: SCENE_SECTION_SENTENCE, not: VIDEO_SECTION_SENTENCE },
    ]
    for (const c of cases) {
      const user = buildExplainUser(c.input)
      expect(user).toContain(c.want)
      expect(user).not.toContain(c.not)
    }
  })

  it('句子的 system 里「在这个视频里」「使用场合」两个名字都不写（第 4 节只说照 user 消息末尾那行）', () => {
    const system = explainSystem('sentence')
    expect(system).not.toContain(VIDEO_SECTION_HEADING)
    expect(system).not.toContain(SCENE_SECTION_HEADING)
    expect(system).toContain('4. 这一节的小标题和写法，照 user 消息末尾那行说明写。')
  })

  /*
    v2.1-M4-7 terra 重跑后 Xixi 定（选 A）：删掉简单档。15~25 → 20~35 → 删，terra 两次都没把 college 归进去。
    钉住它没被加回来——要加回来，先回头看 TDD §7.7 那三轮的记录。
  */
  it('单词骨架里没有"简单词"那一档了（单词、词组都 60~120 行）', () => {
    const system = explainSystem('word')
    expect(system).not.toContain('简单词')
    expect(system).not.toContain('20~35')
    expect(system).toContain('单词、词组都一样：每一节都按下面的条数**写满**，总共 60~120 行。')
  })

  it('单词 / 词组不发「使用场合」那行（那是句子专用的）', () => {
    for (const kind of ['word', 'phrase'] as const) {
      expect(buildExplainUser({ term: 'college', kind })).not.toContain(SCENE_SECTION_HEADING)
      expect(buildExplainUser({ term: 'college', kind, ...video })).not.toContain(SCENE_SECTION_HEADING)
    }
  })

  it('指令里不带【视频】【原句】【前后】这些标记（离线替身按标记判断有没有视频，带上会误判）', () => {
    for (const line of [VIDEO_SECTION_WORD, VIDEO_SECTION_SENTENCE, SCENE_SECTION_SENTENCE]) {
      expect(line).not.toMatch(/【[^】]+】/)
    }
  })

  it('指令放在视频上下文之后、收藏词之前', () => {
    const lines = buildExplainUser({ term: 'college', kind: 'word', ...video, recentVocab: ['seek'] }).split('\n')
    const at = lines.indexOf(VIDEO_SECTION_WORD)
    expect(at).toBeGreaterThan(lines.indexOf('（后）a1.'))
    expect(at).toBeLessThan(lines.findIndex((l) => l.startsWith('【我最近收藏的词】')))
  })
})
