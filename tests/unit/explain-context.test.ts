import {
  NEIGHBOR_COUNT,
  NEIGHBOR_MAX_CHARS,
  NO_NEIGHBORS,
  neighborsOf,
  sanitizeNeighbors,
} from '@shared/explain-context'
import { describe, expect, it } from 'vitest'
import {
  CONTEXT_MARKER,
  NEIGHBORS_MARKER,
  VIDEO_MARKER,
  buildExplainUser,
} from '../../electron/main/services/llm/prompt'

/**
 * 「在这个视频里」的上下文（v2.1-M4-5，TDD §7.5）。全部离线、纯函数。
 * 接线（渲染进程真的把它带到了主进程）在 `tests/e2e/explain-context.spec.ts`。
 */

const S = ['s0.', 's1.', 's2.', 's3.', 's4.', 's5.']

describe('neighborsOf：从字幕里取前后各两句', () => {
  it('中间的句子：前 2 句、后 2 句，按时间顺序', () => {
    expect(neighborsOf(S, 3, 'word')).toEqual({ before: ['s1.', 's2.'], after: ['s4.', 's5.'] })
  })

  it('第一句：前面一句都没有；第二句：前面只有一句', () => {
    expect(neighborsOf(S, 0, 'word')).toEqual({ before: [], after: ['s1.', 's2.'] })
    expect(neighborsOf(S, 1, 'word')).toEqual({ before: ['s0.'], after: ['s2.', 's3.'] })
  })

  it('最后一句：后面一句都没有', () => {
    expect(neighborsOf(S, 5, 'word')).toEqual({ before: ['s3.', 's4.'], after: [] })
  })

  it('整份字幕只有一句：前后都是空的', () => {
    expect(neighborsOf(['only.'], 0, 'only')).toEqual(NO_NEIGHBORS)
  })

  it('-1 / 越界 / 非整数（不是从字幕里划的，比如搜索框）→ 一句都不给', () => {
    for (const i of [-1, 6, 99, 1.5, Number.NaN]) expect(neighborsOf(S, i, 'x')).toEqual(NO_NEIGHBORS)
  })

  it('空字幕句丢掉', () => {
    expect(neighborsOf(['a.', '  ', 'b.', 'c.', ''], 2, 'x')).toEqual({ before: ['a.'], after: ['c.'] })
  })

  /*
    选中跨了句（句子类常见）：已经被选中内容包含的那句不再当前后句发，
    免得同一句话在请求里出现两遍（Xixi 2026-11-24 同意）。
    比较时大小写 / 空白 / 弯撇号都不算差别。
  */
  it('选中跨句：已经在选中内容里的那句不再当前后句', () => {
    const texts = ['A one.', 'B two.', 'C three.', "D it’s four.", 'E five.']
    expect(neighborsOf(texts, 2, "c three.  d it's FOUR.")).toEqual({
      before: ['A one.', 'B two.'],
      after: ['E five.'],
    })
  })
})

describe('sanitizeNeighbors：主进程拼进提示词之前再清一遍', () => {
  it('正常的原样通过', () => {
    expect(sanitizeNeighbors({ before: ['a'], after: ['b'] })).toEqual({ before: ['a'], after: ['b'] })
  })

  it('每边最多 2 句：before 留离原句最近的（末尾），after 留开头', () => {
    expect(sanitizeNeighbors({ before: ['b1', 'b2', 'b3'], after: ['a1', 'a2', 'a3'] })).toEqual({
      before: ['b2', 'b3'],
      after: ['a1', 'a2'],
    })
    expect(NEIGHBOR_COUNT).toBe(2)
  })

  it('每句最多 200 字，超出的截断并加「…」；按字符数', () => {
    const long = '字'.repeat(NEIGHBOR_MAX_CHARS + 50)
    const [clipped] = sanitizeNeighbors({ before: [long], after: [] }).before
    expect(Array.from(clipped)).toHaveLength(NEIGHBOR_MAX_CHARS + 1)
    expect(clipped.endsWith('…')).toBe(true)
    const exact = '字'.repeat(NEIGHBOR_MAX_CHARS)
    expect(sanitizeNeighbors({ before: [exact], after: [] }).before).toEqual([exact])
  })

  it('空句、非字符串丢掉；形状不对整个当没有', () => {
    expect(sanitizeNeighbors({ before: ['  ', 3, 'a', null], after: 'nope' })).toEqual({
      before: ['a'],
      after: [],
    })
    for (const bad of [null, undefined, 'x', 42, []]) expect(sanitizeNeighbors(bad)).toEqual(NO_NEIGHBORS)
  })
})

describe('buildExplainUser：【视频】【原句】【前后】', () => {
  const video = {
    term: 'college',
    kind: 'word' as const,
    context: 'I never graduated from college.',
    videoTitle: 'Steve Jobs 2005 Stanford Commencement Address',
    neighbors: { before: ['b1.', 'b2.'], after: ['a1.'] },
  }

  it('从视频里查的词：三样都发，前后句按（前）/（后）一行一句', () => {
    const lines = buildExplainUser(video).split('\n')
    expect(lines).toContain(`${VIDEO_MARKER}Steve Jobs 2005 Stanford Commencement Address`)
    expect(lines).toContain(`${CONTEXT_MARKER}I never graduated from college.`)
    const at = lines.indexOf(NEIGHBORS_MARKER)
    expect(lines.slice(at, at + 4)).toEqual([NEIGHBORS_MARKER, '（前）b1.', '（前）b2.', '（后）a1.'])
  })

  it('⚠️ 搜索框查的词（三样都没有）：user 消息和以前逐字相同', () => {
    expect(buildExplainUser({ term: 'college', kind: 'word' })).toBe(
      '【词条】college\n【类型】word\n这是一个单词。',
    )
  })

  it('有哪样发哪样：没标题就没有【视频】，没前后句就没有【前后】', () => {
    const user = buildExplainUser({ ...video, videoTitle: '  ', neighbors: NO_NEIGHBORS })
    expect(user).not.toContain(VIDEO_MARKER)
    expect(user).not.toContain(NEIGHBORS_MARKER)
    expect(user).toContain(CONTEXT_MARKER)
  })

  it('句子类：不发【原句】（【词条】就是原句），但发【视频】和【前后】', () => {
    const user = buildExplainUser({ ...video, term: 'I never graduated from college.', kind: 'sentence' })
    expect(user).not.toContain(CONTEXT_MARKER)
    expect(user).toContain(VIDEO_MARKER)
    expect(user).toContain(NEIGHBORS_MARKER)
  })

  it('拼之前再清一遍：传进来 3 句 / 超长句，发出去的是清过的', () => {
    const user = buildExplainUser({
      ...video,
      neighbors: { before: ['x1', 'x2', 'x3'], after: ['字'.repeat(300)] },
    })
    expect(user).not.toContain('（前）x1')
    expect(user).toContain('（前）x3')
    expect(user).toContain(`（后）${'字'.repeat(NEIGHBOR_MAX_CHARS)}…`)
  })

  it('旧写法「它出现在这句话里：」不再出现（换成了【原句】）', () => {
    expect(buildExplainUser(video)).not.toContain('它出现在这句话里')
  })
})
