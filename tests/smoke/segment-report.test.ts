import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import type { Cue, ShadowUnit } from '@shared/types'
import { YtDlpCaptionsSource } from '../../electron/main/services/captions-source'
import { resolveApiKey, resolveLlmSettings } from '../../electron/main/services/llm/config'
import { createLlmProvider } from '../../electron/main/services/llm/createProvider'
import { applyPunctuation, cuesToPlainText } from '../../electron/main/services/punctuation'
import { restorePunctuatedText } from '../../electron/main/services/punctuation-service'
import { segment, toTokens } from '../../electron/main/services/segmenter'

/**
 * 断句质量报告工具，不是断言型测试。
 *
 *   SEG_URL=<youtube 链接> npm run seg:report
 *
 * 调完断句参数用它在真实视频上看效果：光看百分比会被骗——
 * 我就靠"硬切率"下降选过一组参数，实际切出来全是 "deal just three" 这种碎片。
 * 所以报告里同时给碎片率和实际文本。
 *
 * 配了 LLM（见 .env.example）时，自动字幕会**多跑一遍标点还原**，
 * 报告里补标点前后并排给出。这是判断"补标点到底值不值"的唯一客观依据：
 * 只看补完的文本会觉得哪儿都好，只有和不补的那版并排才看得出差在哪。
 */

const SENTENCE_END = /[.!?…]["')\]]?$/
const OUT = join(import.meta.dirname, '../../artifacts/segment-report.txt')

function analyse(units: ShadowUnit[], cues: Cue[]): string[] {
  const toks = toTokens(cues)
  const startIndex = new Map(toks.map((t, i) => [t.startMs, i]))

  let abrupt = 0
  let boundaries = 0
  for (let i = 0; i < units.length - 1; i++) {
    const firstOfNext = startIndex.get(units[i + 1].startMs)
    const last = firstOfNext === undefined ? undefined : toks[firstOfNext - 1]
    if (!last) continue
    boundaries++
    // 切点处既没有明显停顿、也没有句末标点 → 多半切在半句中间
    if (last.silenceAfterMs < 300 && !SENTENCE_END.test(last.text)) abrupt++
  }

  const words = units.map((u) => u.text.split(/\s+/).length)
  const durations = units.map((u) => u.endMs - u.startMs)
  const pct = (n: number, d: number) => `${Math.round((n / (d || 1)) * 100)}%`
  const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0

  return [
    `单元数: ${units.length}（原始字幕 ${cues.length} 条）`,
    `切在半句中间: ${abrupt}/${boundaries} = ${pct(abrupt, boundaries)}`,
    `碎片(<5 词): ${words.filter((w) => w < 5).length} = ${pct(words.filter((w) => w < 5).length, words.length)}`,
    `词数  中位=${median(words)}  最长=${Math.max(...words)}`,
    `时长  中位=${median(durations)}ms  最长=${Math.max(...durations)}ms`,
  ]
}

/** 配了 LLM 就返回一个 provider，没配返回 null（报告降级成只有"不补"那一版） */
function tryProvider() {
  try {
    const settings = resolveLlmSettings({})
    const { key } = resolveApiKey(settings.provider, null)
    return { provider: createLlmProvider(settings, key), settings }
  } catch {
    return null
  }
}

describe.skipIf(process.env.SMOKE !== '1')('断句质量报告', () => {
  it('对 SEG_URL 指定的视频出一份报告', async (ctx) => {
    const url = process.env.SEG_URL
    if (!url) {
      ctx.skip('未设置 SEG_URL，跳过（用法：SEG_URL=<链接> npm run seg:report）')
      return
    }

    const result = await new YtDlpCaptionsSource().fetch(url)
    const units = segment(result.cues)

    const lines = [
      `视频: ${result.video.title}`,
      `字幕: ${result.source === 'manual' ? '人工' : '自动(ASR)'}  ${result.hasWordTimings ? '含词级时间' : '仅整句时间'}`,
      '',
      '=== 不补标点（回退路径：停顿 + 词数）===',
      ...analyse(units, result.cues),
      '',
      '--- 前 25 句 ---',
      ...units.slice(0, 25).map((u, i) => `[${i}] ${Math.round(u.startMs / 1000)}s  ${u.text}`),
    ]

    const llm = result.source === 'auto' ? tryProvider() : null
    if (result.source === 'manual') {
      lines.push('', '（人工字幕自带标点，不走标点还原）')
    } else if (!llm) {
      lines.push('', '（没配 LLM，跳过标点还原那一版。配置见 .env.example）')
    } else {
      const plain = cuesToPlainText(result.cues)
      const restored = await restorePunctuatedText(llm.provider, plain)
      const applied = applyPunctuation(result.cues, restored.text)
      const withPunct = segment(applied.cues)

      lines.push(
        '',
        `=== 补标点后（${llm.settings.provider} / ${llm.provider.model}）===`,
        `分块: ${restored.succeeded}/${restored.total} 块补成功`,
        // coverage 是这条链路的命门：原词对不上就说明模型改了词，
        // 低于 70% 时产品代码会整段回退，这里如实打出来
        `原词对齐率(coverage): ${Math.round(applied.coverage * 100)}%`,
        ...analyse(withPunct, applied.cues),
        '',
        '--- 前 25 句 ---',
        ...withPunct.slice(0, 25).map((u, i) => `[${i}] ${Math.round(u.startMs / 1000)}s  ${u.text}`),
      )
    }

    mkdirSync(join(import.meta.dirname, '../../artifacts'), { recursive: true })
    writeFileSync(OUT, lines.join('\n'))
    console.log(`\n${lines.join('\n')}\n\n报告已写入 ${OUT}`)
  }, 600_000)
})
