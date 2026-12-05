import { describe, expect, it } from 'vitest'
import { DEFAULT_SHADOW_CONFIG } from '@shared/shadow-config'
import type { Cue } from '@shared/types'
import { applyPunctuation, cuesToPlainText } from '../../electron/main/services/punctuation'
import { segment } from '../../electron/main/services/segmenter'

/**
 * **补标点不许把 `>>` 吃掉**（v2-M1 §3.4）。
 *
 * ## 丢失机制（不是"对不上被丢弃"）
 *
 *     原文 token   ">> you"
 *     送给模型     ">> you"        模型把 `>>` 当噪声删掉
 *     模型回       "you"
 *     对齐         normalizeWord(">> you") === normalizeWord("you") === "you"
 *     → **对上了**，于是 applyPunctuation 用模型版本重建 cue → `>>` 消失
 *
 * 所以调对齐阈值救不了，必须在送模型之前把 `>>` 拿下来自己保管。
 *
 * 这不是推测：2026-10-06 真机上旧版 app 给 Nectar House 补标点，
 * 1669 条 cue 变成 1622 条、`>>` 全部消失（v2 TDD §11b）。
 */

/** 带词级时间的 cue。`>>` 按实测形态写：和下一个词同在一个 word token 里 */
function cue(words: string[], startMs = 0, gapMs = 400): Cue {
  return {
    text: words.join(' '),
    startMs,
    endMs: startMs + words.length * gapMs,
    words: words.map((w, i) => ({ text: w, startMs: startMs + i * gapMs })),
  }
}

const allText = (cues: Cue[]) => cues.map((c) => c.text).join(' ')

describe('送给模型之前', () => {
  it('`>>` 不出现在喂给模型的文本里', () => {
    const plain = cuesToPlainText([cue(['>> you', 'want', 'a', 'banana?'])])
    expect(plain).toBe('you want a banana?')
    expect(plain).not.toContain('>')
  })

  /**
   * 顺带修掉的一件事：`">> [laughter]"` 原先**不被**当成非语音
   * （`NON_SPEECH` 不认 `>>` 前缀），会被当成一个实词喂给模型。
   * 剥掉 `>>` 之后它正好变成 `"[laughter]"`，被认出来并排除。
   */
  it('">> [laughter]" 不再被当成实词喂给模型', () => {
    const plain = cuesToPlainText([cue(['>> [laughter]', 'Next', 'words.'])])
    expect(plain).toBe('Next words.')
  })
})

describe('贴回之后 `>>` 要回来', () => {
  it('普通换人：模型删掉了 `>>`，我们自己加回去', () => {
    const cues = [cue(['>> you', 'want', 'a', 'banana?'])]
    const { cues: out, coverage } = applyPunctuation(cues, 'You want a banana?')

    expect(coverage).toBe(1)
    expect(allText(out)).toBe('>> You want a banana?')
    // 词级时间没动
    expect(out[0].words?.[0]).toEqual({ text: '>> You', startMs: 0 })
    expect(out[0].words?.[1]).toEqual({ text: 'want', startMs: 400 })
  })

  /**
   * ⚠️ **带 `>>` 的那个词本身就是模型要删的噪声词。**
   *
   * `uh` / `um` / 口吃重复正是模型最爱删的；`">> uh"` 的 `uh` 一旦被删，
   * 标记挂在它身上就跟着没了，补过标点的视频 R0 **静默失效**。
   * 和 segmenter 里 `stripNonSpeech` 同一条原则：换人比承载它的那个词更重要。
   */
  it('换人的那个词被模型删掉时，`>>` 传给下一个存活的词', () => {
    const cues = [cue(['>> uh', 'um', 'Hello', 'there.'])]
    const { cues: out } = applyPunctuation(cues, 'Hello there.')

    expect(allText(out)).toBe('>> Hello there.')
  })

  it('">> [laughter]" 整条被排除时，换人也传给下一个词', () => {
    const cues = [cue(['>> [laughter]', 'Next', 'words.'])]
    const { cues: out } = applyPunctuation(cues, 'Next words.')

    expect(allText(out)).toBe('>> Next words.')
  })

  it('没有换人标记时不会凭空多出 `>>`', () => {
    const { cues: out } = applyPunctuation([cue(['hello', 'world'])], 'Hello world.')
    expect(allText(out)).toBe('Hello world.')
  })

  it('多处换人各自还原到自己的位置', () => {
    const cues = [cue(['>> One.', 'two.', '>> Three.', 'four.'])]
    const { cues: out } = applyPunctuation(cues, 'One. Two. Three. Four.')
    expect(allText(out)).toBe('>> One. Two. >> Three. Four.')
  })

  /**
   * 模型什么都没返回时，每个槽都是 `tail-unmatched`、保留原词，覆盖率 0——
   * 上层（`punctuateCues`）会据此整段回退，不写缓存。
   *
   * 这里要钉的是：**连这条失败路径上 `>>` 也不许丢**。
   * 回退意味着"这次当没补过"，那原文就该原样回来，包括换人标记。
   */
  it('模型把整段都删光时不崩，原词和 `>>` 都原样留着', () => {
    const { cues: out, coverage } = applyPunctuation([cue(['>> uh', 'um'])], '')

    expect(coverage).toBe(0)
    expect(allText(out)).toBe('>> uh um')
    expect(out[0].words?.map((w) => w.startMs)).toEqual([0, 400])
  })
})

/**
 * **端到端**：补标点 → 断句，R0 仍然生效。
 *
 * 这条钉的是"还原出来的形态必须和原始 ASR 一字不差"（`">> "` + 词）。
 * 要是还原成 `">>Word"` 或 `"<<Word"`，上面那些用例照样全绿，
 * 而 segmenter 的 R0 认不出来——补过标点的视频换人就不断句了，
 * **而且界面上看不出任何异常**。
 */
describe('端到端：补完标点之后 R0 还认得出换人', () => {
  it('补标点 → 断句，换人处仍然断开、`>>` 不出现在单元里', () => {
    const cues = [cue(['>> you', 'want', 'a', 'banana?', '>> Yeah.', 'Okay.'])]
    const { cues: punctuated } = applyPunctuation(cues, 'You want a banana? Yeah. Okay.')

    const units = segment(punctuated, DEFAULT_SHADOW_CONFIG)

    expect(units.map((u) => u.text)).toEqual(['You want a banana?', 'Yeah.', 'Okay.'])
    expect(units.map((u) => u.speakerChange)).toEqual([true, true, undefined])
    expect(units.map((u) => u.text).join(' ')).not.toContain('>')
  })

  it('换人词被模型删掉的那种，断句后换人边界仍在', () => {
    const cues = [cue(['Hello', 'there.', '>> uh', 'Hi', 'back.'])]
    const { cues: punctuated } = applyPunctuation(cues, 'Hello there. Hi back.')

    const units = segment(punctuated, DEFAULT_SHADOW_CONFIG)
    expect(units.map((u) => u.text)).toEqual(['Hello there.', 'Hi back.'])
    expect(units[1].speakerChange).toBe(true)
  })
})
