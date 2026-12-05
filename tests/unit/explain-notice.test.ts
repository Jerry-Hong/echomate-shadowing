import {
  MAX_CONTEXT_CHARS,
  STALL_NOTICE_MS,
  originNotice,
  splitBold,
  stallNotice,
  waitNotice,
  truncateContext,
} from '@shared/explain-notice'
import type { AiExplainOrigin } from '@shared/types'
import { describe, expect, it } from 'vitest'

/**
 * 讲解卡片上那几句生成出来的提示文字（v2.1-M3-4，TDD §6.7）。
 *
 * ## 这一组为什么重要
 *
 * 记忆点：**界面文案的缺陷断言抓不到**——空白会被归一化，没人正面验过的
 * 那行字怎么写都绿。这里把三条规则逐条钉死：
 *   · 同一个视频命中时**不显示**来源提示（显示了是噪音，而且像出了错）；
 *   · 来源是搜索框时**不能**出现"来自视频《》"（书名号里空着，看着像数据坏了）；
 *   · 原句要截断（整句讲解的原句能占掉半张卡片）。
 *
 * ⚠️ 这一组全绿**不等于界面接对了**：组件有没有真的调、调的时机对不对，
 * 只有 e2e + 截图看得见（§2.4）。两边都有。
 */

const base: AiExplainOrigin = {
  videoId: 'vid-A',
  videoTitle: '乔布斯 2005 斯坦福演讲',
  context: 'I never graduated from college.',
  model: 'fake-model',
  createdAt: 1_700_000_000_000,
}

describe('originNotice', () => {
  it('刚生成的（没有来源）→ 不显示', () => {
    expect(originNotice(null, 'vid-A')).toBeNull()
  })

  /**
   * ⚠️ Xixi 2026-11-06 定：同一个视频里反复查同一个词是**最常见**的情形，
   * 每次都提示一句"这段讲解来自视频《你正在看的这个》"纯属噪音，
   * 还会让人以为哪里不对。
   */
  it('命中的就是当前这个视频生成的 → 不显示', () => {
    expect(originNotice(base, 'vid-A')).toBeNull()
  })

  it('跨视频命中 → 带视频名和原句', () => {
    const n = originNotice(base, 'vid-B')
    expect(n?.text).toBe('这段讲解来自视频《乔布斯 2005 斯坦福演讲》中的这句：')
    expect(n?.quote).toBe('I never graduated from college.')
  })

  /** 现在在搜索框里查词（没有当前视频），而讲解来自某个视频——那确实是别处来的 */
  it('当前没有视频、讲解来自视频 → 照样显示', () => {
    expect(originNotice(base, null)?.text).toContain('《乔布斯 2005 斯坦福演讲》')
  })

  /**
   * ⚠️⚠️ Xixi 2026-11-06 定的那条：来源是**搜索框**时不能出现"来自视频《》"。
   * 书名号里空着那一版不报错、照常显示，看上去像数据坏了。
   */
  it('来源是搜索框（没有 videoId）→ 写「来自搜索」，不出现书名号', () => {
    const n = originNotice({ ...base, videoId: null, videoTitle: null, context: null }, 'vid-A')
    expect(n?.text).toBe('这段讲解来自搜索。')
    expect(n?.text).not.toContain('《')
    expect(n?.quote).toBeNull()
  })

  /** 搜索框那条路即使带上了 context（理论上不该有）也不拼"中的这句" */
  it('来源是搜索框但库里存着 context → 仍然不带原句', () => {
    const n = originNotice({ ...base, videoId: null, videoTitle: null }, 'vid-A')
    expect(n?.text).toBe('这段讲解来自搜索。')
    expect(n?.quote).toBeNull()
  })

  /** 视频可能被删了 / 当初就没抓到标题：不能印出一对空书名号 */
  it('有视频但没标题 → 写「另一个视频」，不出现书名号', () => {
    const n = originNotice({ ...base, videoTitle: null }, 'vid-B')
    expect(n?.text).toBe('这段讲解来自另一个视频中的这句：')
    expect(n?.text).not.toContain('《')
  })

  it('有视频没原句 → 只说来自哪个视频，句尾是句号不是冒号', () => {
    const n = originNotice({ ...base, context: null }, 'vid-B')
    expect(n?.text).toBe('这段讲解来自视频《乔布斯 2005 斯坦福演讲》。')
    expect(n?.quote).toBeNull()
  })

  it('原句只有空白 → 当成没有原句', () => {
    expect(originNotice({ ...base, context: '   \n ' }, 'vid-B')?.quote).toBeNull()
  })

  /** 整句讲解：原句本身就一两百字，不截断会占掉半张卡片（Xixi 2026-11-06 定） */
  it('原句很长 → 截断，不占半张卡片', () => {
    const long =
      'Stay hungry, stay foolish, and remember that your time is limited so do not waste it living someone else life.'
    const n = originNotice({ ...base, context: long }, 'vid-B')
    expect(n?.quote?.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS + 1)
    expect(n?.quote?.endsWith('…')).toBe(true)
  })
})

describe('truncateContext', () => {
  it('短句原样返回，不加省略号', () => {
    expect(truncateContext('I never graduated.')).toBe('I never graduated.')
  })

  it('多余空白和换行先压平（原句跨两条字幕时会带换行）', () => {
    expect(truncateContext('I  never\ngraduated.')).toBe('I never graduated.')
  })

  /** `graduat…` 看着像出了 bug，所以切点退到最后一个空格 */
  it('不在单词中间切', () => {
    const s = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk llll'
    const out = truncateContext(s, 20)
    expect(out).toBe('aaaa bbbb cccc dddd…')
    expect(out.length).toBe(20)
  })

  /** 中文没有空格，退不动就硬切——这是对的，总比砍掉一大半好 */
  it('一个空格都没有时硬切', () => {
    expect(truncateContext('这是一句很长的中文原句没有任何空格可以用来断开', 10)).toBe(
      '这是一句很长的中文原…',
    )
  })
})

/*
  v2.1-M4-7：推理型模型先"想"时首片前的提示换成中性的「模型还在思考」（Xixi 2026-11-27 定）。
*/
describe('waitNotice', () => {
  it('推理型模型、还一个字没出来、过了 8 秒 →「模型还在思考」，中性', () => {
    expect(waitNotice(12_400, { thinking: true, hasText: false })).toEqual({
      text: '模型还在思考（已 12 秒）',
      tone: 'thinking',
    })
  })

  it('推理型模型已经开始写了又停住 → 回到「还在等供应商回应」，提醒色', () => {
    expect(waitNotice(9_000, { thinking: true, hasText: true })).toEqual({
      text: '还在等供应商回应（已 9 秒）',
      tone: 'waiting',
    })
  })

  it('阳性对照：不是推理型模型 → 照旧「还在等供应商回应」', () => {
    expect(waitNotice(9_000, { thinking: false, hasText: false })).toEqual({
      text: '还在等供应商回应（已 9 秒）',
      tone: 'waiting',
    })
  })

  it('8 秒门槛对两种都一样；怪数不说话', () => {
    expect(waitNotice(STALL_NOTICE_MS - 1, { thinking: true, hasText: false })).toBeNull()
    expect(waitNotice(STALL_NOTICE_MS - 1, { thinking: false, hasText: false })).toBeNull()
    expect(waitNotice(Number.NaN, { thinking: true, hasText: false })).toBeNull()
  })
})

describe('stallNotice', () => {
  it('刚开始 / 刚收到分片 → 什么都不说', () => {
    expect(stallNotice(0)).toBeNull()
    expect(stallNotice(STALL_NOTICE_MS - 1)).toBeNull()
  })

  /**
   * 8 秒以内就提示的话，每一次正常解词都会闪一下这句话，
   * 于是它真正该出现的时候没人会当回事。
   */
  it('到了阈值 → 告诉用户还在等，并带上秒数', () => {
    expect(stallNotice(STALL_NOTICE_MS)).toBe('还在等供应商回应（已 8 秒）')
    expect(stallNotice(12_400)).toBe('还在等供应商回应（已 12 秒）')
  })

  it('没有收到过任何分片（lastChunkAt 为 0 算出来的怪数）→ 不说话', () => {
    expect(stallNotice(Number.NaN)).toBeNull()
    expect(stallNotice(Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('splitBold', () => {
  const shown = (s: string) => splitBold(s).map((x) => x.text).join('')

  it('成对的标记切成加粗段', () => {
    expect(splitBold('**核心意思**：写在这里')).toEqual([
      { bold: true, text: '核心意思' },
      { bold: false, text: '：写在这里' },
    ])
  })

  /**
   * ⚠️⚠️ 这一条就是截图 24 抓到的那个（Xixi 2026-11-06）。
   * 分片按字数切，`**按场景分**` 很容易被切成 `**按` + `场景分**`，
   * 配不上对的那个标记会**原样显示在屏幕上**：每生成一个小标题闪一次 `**按`。
   * 不报错、不影响最终结果——只有盯着中间态才看得见。
   */
  it('流到一半：落单的开标记不许露出来，后面那截直接加粗', () => {
    const half = '正文在这里\n\n**按'
    expect(shown(half)).not.toContain('*')
    expect(splitBold(half)).toEqual([
      { bold: false, text: '正文在这里\n\n' },
      { bold: true, text: '按' },
    ])
  })

  /** `**` 正好被分片从中间切开：末尾剩一个孤零零的 `*` */
  it('结尾落单的单个星号也吃掉', () => {
    expect(shown('正文在这里\n\n*')).toBe('正文在这里\n\n')
    expect(shown('**粗**然后*')).toBe('粗然后')
  })

  it('下一片到齐之后，同一段文字正常加粗（而且一个星号都不剩）', () => {
    const full = '正文在这里\n\n**按场景分**：往下是列表'
    expect(shown(full)).toBe('正文在这里\n\n按场景分：往下是列表')
    expect(splitBold(full).find((s) => s.bold)?.text).toBe('按场景分')
  })

  it('没有标记时原样一段', () => {
    expect(splitBold('一句大白话')).toEqual([{ bold: false, text: '一句大白话' }])
  })

  /**
   * ⚠️ 读回来的文本（去掉标记之后）必须和库里那段只差 `**`——
   * e2e 的「界面最终文本 === ai_explains.text」靠的就是这条关系。
   */
  it('完整文本去掉标记 === 原文去掉 **', () => {
    const text = '**a** 中间 **b**\n\n尾巴'
    expect(shown(text)).toBe(text.replace(/\*\*/g, ''))
  })
})
