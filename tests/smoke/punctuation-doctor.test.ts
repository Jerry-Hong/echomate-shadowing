import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { Cue, WordTiming } from '@shared/types'
import { resolveApiKey, resolveLlmSettings } from '../../electron/main/services/llm/config'
import { createLlmProvider } from '../../electron/main/services/llm/createProvider'
import { buildPunctuationUser, PUNCTUATION_SYSTEM } from '../../electron/main/services/llm/prompt'
import type { LlmProvider } from '../../electron/main/services/llm/types'
import {
  alignWords,
  applyPunctuation,
  chunkWords,
  cuesToPlainText,
  normalizePunctuatedText,
  normalizeWord,
} from '../../electron/main/services/punctuation'
import {
  PUNCTUATION_DEFAULTS,
  restorePunctuatedText,
} from '../../electron/main/services/punctuation-service'
import { segment } from '../../electron/main/services/segmenter'

/**
 * 补标点链路的**排查工具**，不是断言型测试。
 *
 *   npm run punct:doctor                       # 用应用里存的那把 key（走 Electron 解密）
 *   PUNCT_VIDEO=<videoId> npm run punct:doctor # 换个视频
 *
 * 它回答的就是那个最难回答的问题：**到底是模型在改词，还是我们这边判错了？**
 * 所以每一块都把三样东西原样留下：
 *   ① 发给模型的原文
 *   ② 模型的原始返回（未经任何处理）
 *   ③ 对齐的逐词判定（对齐率 + 每个"改词/多词/少词"的具体位置）
 *
 * 为什么必须有这个：整条链路原先只在 FakeLlmProvider 上验过，
 * 而假供应商根本不发 HTTP 请求——真实请求体里有个致命参数，
 * 离线测试一辈子也碰不到（见 LlmRequest.format）。
 */

const OUT = join(import.meta.dirname, '../../artifacts/punctuation-doctor.txt')

/** 应用真实的数据库。排查要用用户真的抓下来的那份字幕，不是 fixture */
function appDbPath(): string {
  return (
    process.env.PUNCT_DB ??
    join(homedir(), 'Library', 'Application Support', 'youtube-shadow-reading', 'shadow.db')
  )
}

function loadCues(videoId: string): Cue[] {
  const db = new Database(appDbPath(), { readonly: true })
  try {
    const video = db.prepare('SELECT id FROM videos WHERE video_id = ?').get(videoId) as
      | { id: number }
      | undefined
    if (!video) return []

    const rows = db
      .prepare('SELECT text, start_ms, end_ms, words_json FROM cues WHERE video_id = ? ORDER BY idx')
      .all(video.id) as Array<{
      text: string
      start_ms: number
      end_ms: number
      words_json: string | null
    }>

    return rows.map((r) => ({
      text: r.text,
      startMs: r.start_ms,
      endMs: r.end_ms,
      words: r.words_json ? (JSON.parse(r.words_json) as WordTiming[]) : undefined,
    }))
  } finally {
    db.close()
  }
}

function setup(ctx: { skip(reason: string): void }) {
  const settings = resolveLlmSettings({})
  const { key } = resolveApiKey(settings.provider, null)
  if (!key || !settings.model.trim()) {
    ctx.skip('未配置 LLM（用 npm run punct:doctor 会自动读应用里存的那把 key）')
    return null
  }

  const videoId = process.env.PUNCT_VIDEO ?? 'UF8uR6Z6KLc'
  const cues = loadCues(videoId)
  if (cues.length === 0) {
    ctx.skip(`应用数据库里没有 ${videoId} 的字幕，先在应用里加载一次这个视频`)
    return null
  }

  return { settings, provider: createLlmProvider(settings, key), videoId, cues }
}

interface ChunkReport {
  index: number
  words: number
  raw: string
  failure: string
  normalized: string
  outWords: number
  ratio: number
  overlap: number
  coverage: number
  /** 模型这一次覆盖到了原词的前几个。小于 words 就是被截断了 */
  reach: number
  /** 覆盖到的那一段里真正对上的比例——**这才是"模型有没有改词"** */
  prefixQuality: number
  odd: string[]
}

/** 打一块，把三样东西都留下来 */
async function probeChunk(
  provider: LlmProvider,
  chunk: string[],
  index: number,
): Promise<ChunkReport> {
  const base: ChunkReport = {
    index,
    words: chunk.length,
    raw: '',
    failure: '',
    normalized: '',
    outWords: 0,
    ratio: 0,
    overlap: 0,
    coverage: 0,
    reach: 0,
    prefixQuality: 0,
    odd: [],
  }

  let raw: string
  try {
    raw = await provider.complete({
      system: PUNCTUATION_SYSTEM,
      user: buildPunctuationUser(chunk.join(' ')),
      maxTokens: PUNCTUATION_DEFAULTS.maxTokens,
      // 和生产代码走同一条路：补标点要纯文本，不能走 JSON 模式
      format: 'text',
    })
  } catch (e) {
    return {
      ...base,
      failure: e instanceof Error ? `${(e as { code?: string }).code ?? ''} ${e.message}` : String(e),
    }
  }

  const normalized = normalizePunctuatedText(raw)
  const out = normalized.split(/\s+/).filter(Boolean)
  const seen = new Set(out.map(normalizeWord))
  const hit = chunk.filter((w) => seen.has(normalizeWord(w))).length
  const { matched, trace } = alignWords(chunk, out)

  let last = -1
  for (const step of trace) if (step.kind !== 'tail-unmatched') last = Math.max(last, step.index)
  const prefix = trace.filter((t) => t.index <= last)
  const good = prefix.filter((t) => t.kind === 'match' || t.kind === 'skipped-insert').length

  return {
    ...base,
    raw,
    normalized,
    outWords: out.length,
    ratio: out.length / chunk.length,
    overlap: hit / chunk.length,
    coverage: matched / chunk.length,
    reach: last + 1,
    prefixQuality: prefix.length > 0 ? good / prefix.length : 0,
    odd: trace
      .filter((s) => s.kind !== 'match')
      .slice(0, 30)
      .map((s) => `  [${s.index}] ${s.kind.padEnd(15)} ${JSON.stringify(s.original)} → ${JSON.stringify(s.result)}`),
  }
}

describe.skipIf(process.env.SMOKE !== '1')('补标点排查', () => {
  it('逐块打出：原文 / 模型原始返回 / 对齐判定', async (ctx) => {
    const env = setup(ctx)
    if (!env) return

    const plain = cuesToPlainText(env.cues)
    const words = plain.split(/\s+/).filter(Boolean)
    const chunks = chunkWords(words, PUNCTUATION_DEFAULTS.chunkSize)

    const lines: string[] = [
      `视频: ${env.videoId}`,
      `供应商: ${env.settings.provider}  模型: ${env.settings.model}  地址: ${env.settings.baseUrl || '(官方)'}`,
      `字幕: ${env.cues.length} 条 → ${words.length} 词 → ${chunks.length} 块（每块 ${PUNCTUATION_DEFAULTS.chunkSize} 词）`,
      '',
    ]

    const reports: ChunkReport[] = []
    for (let i = 0; i < chunks.length; i++) {
      reports.push(await probeChunk(env.provider, chunks[i], i))
    }

    lines.push(
      '━━━ 每块的判定（每块只问一次，不续问——所以这里看到的截断率就是裸的截断率）━━━',
      '块  原文词  输出词  覆盖到  前缀质量  结论',
    )
    for (const r of reports) {
      const verdict = r.failure
        ? `调用失败: ${r.failure}`
        : r.prefixQuality < PUNCTUATION_DEFAULTS.minPrefixQuality
          ? '✗ 模型在改词'
          : r.reach < r.words
            ? `⚠ 被截断（生产代码会从第 ${r.reach} 词接着问）`
            : '✓ 一次跑完'
      lines.push(
        `${String(r.index).padEnd(3)} ${String(r.words).padEnd(7)} ${String(r.outWords).padEnd(7)} ` +
          `${String(r.reach).padEnd(7)} ${r.prefixQuality.toFixed(3).padEnd(9)} ${verdict}`,
      )
    }

    const truncated = reports.filter((r) => !r.failure && r.reach < r.words).length
    lines.push(
      '',
      `一次跑完: ${reports.length - truncated - reports.filter((r) => r.failure).length}/${reports.length}　` +
        `被截断: ${truncated}　调用失败: ${reports.filter((r) => r.failure).length}`,
      '被截断是常态（供应商的内容过滤器会掐断长篇逐字转写），生产代码会接着没补完的地方继续问。',
    )

    // 详细看两块：第一块（基准）和第一块真出问题的（调用失败 / 模型改词）
    const detail = [
      reports[0],
      reports.find((r) => r.failure || r.prefixQuality < PUNCTUATION_DEFAULTS.minPrefixQuality),
    ]
    for (const r of detail) {
      if (!r) continue
      lines.push(
        '',
        `━━━━━━ 第 ${r.index} 块细节 ━━━━━━`,
        '① 发给模型的原文',
        chunks[r.index].join(' '),
        '',
        '② 模型的原始返回',
        r.failure ? `【调用本身就失败了】${r.failure}` : r.raw,
        '',
        '②b 规整之后',
        r.normalized,
        '',
        `③ 对齐判定（覆盖到前 ${r.reach}/${r.words} 词，前缀质量 ${r.prefixQuality.toFixed(3)}）— 没有直接对上的位置：`,
        ...(r.odd.length > 0 ? r.odd : ['  （没有，整块逐词对上）']),
      )
      if (detail[0] === detail[1]) break
    }

    writeReport(lines)
    console.log(`\n${lines.join('\n')}\n\n报告已写入 ${OUT}`)

    // 断言只盯两件**真正致命**的事：
    //   1. 调用本身不能失败（请求形状错了就是这里红）
    //   2. 模型不能改词（改词才是"链路做不成"，截断只是要多问一次）
    // 截断**不**判失败——它是供应商的常态，生产代码会续问。
    const failed = reports.filter((r) => r.failure)
    expect(failed.map((r) => `块${r.index}: ${r.failure}`), `详见 ${OUT}`).toEqual([])

    const rewriting = reports.filter(
      (r) => !r.failure && r.prefixQuality < PUNCTUATION_DEFAULTS.minPrefixQuality,
    )
    expect(
      rewriting.map((r) => `块${r.index}: 前缀质量 ${r.prefixQuality.toFixed(2)}`),
      `模型在改词，不是我们判严了。详见 ${OUT}`,
    ).toEqual([])
  }, 900_000)

  /** 上一条确认每块都没问题之后，这条把整个视频真的跑通一遍 */
  it('整个视频跑通：补标点 → 贴回 → 断句', async (ctx) => {
    const env = setup(ctx)
    if (!env) return

    const plain = cuesToPlainText(env.cues)
    const restored = await restorePunctuatedText(env.provider, plain)
    const applied = applyPunctuation(env.cues, restored.text)
    // 和生产代码一样：补过标点就按"带标点"断句
    const units = segment(applied.cues)
    const before = segment(env.cues)

    const lines = [
      '',
      '━━━ 整篇 ━━━',
      `分块: ${restored.succeeded}/${restored.total} 成功`,
      `原词对齐率: ${(applied.coverage * 100).toFixed(1)}%`,
      `断句: 不补 ${before.length} 句 → 补完 ${units.length} 句`,
      `以句末标点收尾的比例: ${((units.filter((u) => /[.!?]$/.test(u.text.trim())).length / units.length) * 100).toFixed(0)}%`,
      '',
      '--- 补完之后的前 15 句 ---',
      ...units.slice(0, 15).map((u, i) => `[${i}] ${Math.round(u.startMs / 1000)}s  ${u.text}`),
      '',
      '--- 同一段不补标点是什么样 ---',
      ...before.slice(0, 8).map((u, i) => `[${i}] ${Math.round(u.startMs / 1000)}s  ${u.text}`),
    ]

    writeReport(lines, true)
    console.log(`\n${lines.join('\n')}\n`)

    expect(restored.succeeded).toBe(restored.total)
    expect(applied.coverage).toBeGreaterThan(PUNCTUATION_DEFAULTS.minCoverage)
    expect(units.filter((u) => /[.!?]$/.test(u.text.trim())).length).toBeGreaterThan(
      units.length / 2,
    )
  }, 900_000)
})

let written = ''

function writeReport(lines: string[], append = false): void {
  mkdirSync(join(import.meta.dirname, '../../artifacts'), { recursive: true })
  written = append ? `${written}\n${lines.join('\n')}` : lines.join('\n')
  writeFileSync(OUT, written)
}
