import Database from 'better-sqlite3'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import type { Cue, ShadowUnit, WordTiming } from '@shared/types'
import { segment, toTokens, type Token } from '../../electron/main/services/segmenter'

/**
 * 断句质量报告（读真实 shadow.db）。
 *
 *   npm run seg:review                       # 默认 Steve Jobs 那个视频
 *   SEG_VIDEO=xJjaJyxgYY4 npm run seg:review # 换一个已经抓过的视频
 *
 * 原先它是"原型 vs 现行"的对比；规则扶正进生产之后没有第二套算法了，
 * 于是改成**只报生产断句的质量**：断点落在真停顿的比例、长度分布、实际文本。
 *
 * 数据直接读**应用真实的 shadow.db**（userData 目录），不是替身——
 * 断句好坏只有在真实字幕的真实时间戳上才谈得上，替身字幕是平的、
 * 停顿都是编的，拿它比等于没比。
 *
 * ⚠️ 只读库，不写任何东西；生产的 `segment()` 一个字没动。
 */

const DB_PATH = join(homedir(), 'Library/Application Support/youtube-shadow-reading/shadow.db')
const VIDEO = process.env.SEG_VIDEO ?? 'UF8uR6Z6KLc'
const OUT = join(import.meta.dirname, '../../artifacts/seg-review.txt')

/** 判定"这里真的有停顿"的门槛。断句用的 pauseMs 就是 500 */
const PAUSE_MS = 500
/** 更宽松的一档，用来看"多少断点连一点气口都没有" */
const WEAK_MS = 200

const ready = Boolean(process.env.SMOKE) && existsSync(DB_PATH)

function loadCues(): { cues: Cue[]; title: string; punctuated: number; hasWords: number } | null {
  const db = new Database(DB_PATH, { readonly: true })
  try {
    const v = db
      .prepare('SELECT id, title, punctuated, has_word_timings FROM videos WHERE video_id = ?')
      .get(VIDEO) as
      | { id: number; title: string; punctuated: number; has_word_timings: number }
      | undefined
    if (!v) return null

    const rows = db
      .prepare('SELECT text, start_ms, end_ms, words_json FROM cues WHERE video_id = ? ORDER BY idx')
      .all(v.id) as Array<{
      text: string
      start_ms: number
      end_ms: number
      words_json: string | null
    }>

    return {
      title: v.title,
      punctuated: v.punctuated,
      hasWords: v.has_word_timings,
      cues: rows.map((r) => ({
        text: r.text,
        startMs: r.start_ms,
        endMs: r.end_ms,
        words: r.words_json ? (JSON.parse(r.words_json) as WordTiming[]) : undefined,
      })),
    }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// 指标
// ---------------------------------------------------------------------------

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0
const pct = (n: number, d: number) => `${((n / (d || 1)) * 100).toFixed(0)}%`

interface Metrics {
  units: number
  /** 断点处的真实停顿（silenceAfterMs），逐个边界 */
  pauses: number[]
  /** 单元末尾到下一个词开口的间隔——用户听到的"死气"时间 */
  deadAir: number[]
  lengths: number[]
  durations: number[]
}

function measure(units: ShadowUnit[], tokens: Token[]): Metrics {
  const byStart = new Map(tokens.map((t, i) => [t.startMs, i]))
  const pauses: number[] = []
  const deadAir: number[] = []

  for (let i = 0; i < units.length - 1; i++) {
    const nextFirst = byStart.get(units[i + 1].startMs)
    const lastIdx = nextFirst === undefined ? undefined : nextFirst - 1
    const last = lastIdx === undefined ? undefined : tokens[lastIdx]
    if (last) pauses.push(last.silenceAfterMs)
    const nextTok = nextFirst === undefined ? undefined : tokens[nextFirst]
    if (nextTok) deadAir.push(nextTok.startMs - units[i].endMs)
  }

  return {
    units: units.length,
    pauses,
    deadAir,
    lengths: units.map((u) => wordCount(u.text)),
    durations: units.map((u) => u.endMs - u.startMs),
  }
}

function report(name: string, m: Metrics): string[] {
  const strong = m.pauses.filter((p) => p >= PAUSE_MS).length
  const weak = m.pauses.filter((p) => p < WEAK_MS).length
  const over = m.lengths.filter((w) => w > 30).length
  const frag = m.lengths.filter((w) => w < 5).length

  return [
    `  ${name}`,
    `    单元数              ${m.units}`,
    `    断点落在真停顿      ${strong}/${m.pauses.length} = ${pct(strong, m.pauses.length)}   (silenceAfter >= ${PAUSE_MS}ms)`,
    `    断点几乎没停顿      ${weak}/${m.pauses.length} = ${pct(weak, m.pauses.length)}   (< ${WEAK_MS}ms，听感就是"话没说完就停")`,
    `    断点停顿中位        ${median(m.pauses)}ms`,
    `    暂停后死气中位      ${median(m.deadAir)}ms`,
    `    词数  中位/最长     ${median(m.lengths)} / ${Math.max(...m.lengths)}`,
    `    超过 30 词          ${over}/${m.units} = ${pct(over, m.units)}`,
    `    碎片(<5 词)         ${frag}/${m.units} = ${pct(frag, m.units)}`,
    `    时长  中位/最长     ${median(m.durations)}ms / ${Math.max(...m.durations)}ms`,
  ]
}

/** 词数分布直方图 */
function histogram(lengths: number[]): string[] {
  const buckets = [
    ['1-4  ', (w: number) => w <= 4],
    ['5-8  ', (w: number) => w >= 5 && w <= 8],
    ['9-12 ', (w: number) => w >= 9 && w <= 12],
    ['13-16', (w: number) => w >= 13 && w <= 16],
    ['17-24', (w: number) => w >= 17 && w <= 24],
    ['25-32', (w: number) => w >= 25 && w <= 32],
    ['33+  ', (w: number) => w >= 33],
  ] as const

  return buckets.map(([label, f]) => {
    const n = lengths.filter(f).length
    const bar = '█'.repeat(Math.round((n / lengths.length) * 40))
    return `    ${label} ${String(n).padStart(4)}  ${bar}`
  })
}

// ---------------------------------------------------------------------------

describe.skipIf(!ready)('断句质量报告', () => {
  it('出质量报告', () => {
    const data = loadCues()
    const out: string[] = []
    // 可变参数：下面好几处是把 report()/histogram() 返回的**整个数组**摊进来的
    const say = (...lines: string[]) => {
      if (lines.length === 0) out.push('')
      else out.push(...lines)
    }

    if (!data) {
      say(`库里没有视频 ${VIDEO}。先在应用里打开它，或用 SEG_VIDEO 指定别的。`)
      console.log(out.join('\n'))
      return
    }

    const tokens = toTokens(data.cues)

    const units = segment(data.cues, { pauseMs: 500 })

    say(`视频 ${VIDEO} — ${data.title}`)
    say(`  punctuated=${data.punctuated}  has_word_timings=${data.hasWords}  ` +
        `cues=${data.cues.length}  词=${tokens.length}`)


    // ── ② 指标 ────────────────────────────────────────────────────
    say('')
    say('='.repeat(78))
    say('② 断点质量与长度分布')
    say('='.repeat(78))
    const m = measure(units, tokens)
    say('')
    say(...report('当前断句（R1/R2/R3）', m))

    // ── ③ 直方图 ──────────────────────────────────────────────────
    say('')
    say('='.repeat(78))
    say('③ 单元长度分布（看有没有超长单元）')
    say('='.repeat(78))
    say('')
    say(...histogram(m.lengths))

    // ── ① 并排看实际切分 ──────────────────────────────────────────
    say('')
    say('='.repeat(78))
    say('① 几处实际切分并排')
    say('='.repeat(78))

    say('')
    say('='.repeat(78))
    say('① 实际切分')
    say('='.repeat(78))
    say('')
    say('  前 16 句：')
    units.slice(0, 16).forEach((u, i) =>
      say(`   ${String(i + 1).padStart(2)}. [${String(wordCount(u.text)).padStart(2)}词] ${u.text}`),
    )
    say('')
    say('  最长的 5 句：')
    for (const u of [...units].sort((a, b) => wordCount(b.text) - wordCount(a.text)).slice(0, 5)) {
      say(`    [${String(wordCount(u.text)).padStart(2)}词 ${u.endMs - u.startMs}ms] ${u.text}`)
    }
    say('')
    say('  以介词/冠词结尾的单元（半句硬切的特征）：')
    const dangling = units.filter((u) => /\b(to|the|a|an|of|in|and|for|as|but|that)$/i.test(u.text.trim()))
    say(`    ${dangling.length} 个`)
    dangling.slice(0, 5).forEach((u) => say(`      ${u.text}`))
    say('')
    say('  含非语音标记的单元（应为 0）：')
    const marked = units.filter((u) => /[\[\]♪]|\((?:inaudible|laughter|applause)\)/i.test(u.text))
    say(`    ${marked.length} 个`)
    marked.slice(0, 5).forEach((u) => say(`      ${u.text}`))

    mkdirSync(join(import.meta.dirname, '../../artifacts'), { recursive: true })
    writeFileSync(OUT, out.join('\n'), 'utf8')
    console.log(out.join('\n'))
    console.log(`\n报告写到 ${OUT}`)
  })
})
