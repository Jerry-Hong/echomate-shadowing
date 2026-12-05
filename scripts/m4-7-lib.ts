/**
 * M4-7 模型对比脚本的**纯逻辑**（TDD §7.4a 三）：价目、费用、上限检查、原始 SSE 解析、
 * 机检、summary / 逐篇 / 并排的 Markdown 生成。
 *
 * ## 为什么单独一个文件
 *
 * 入口 `m4-7-compare.mts` 一加载就装 resolve 钩子、读参数、碰终端，用例 import 不了它。
 * 这里只放"给定输入 → 输出"的函数，`tests/unit/m4-7-compare.test.ts` 直接测——
 * §7.4a 要求的离线自检就是这一层 + `--dry-run` + `tsc`。
 *
 * ⚠️ 这里不许有运行时的 `@shared/*` import（脚本由 `node` 直接跑，别名靠入口的钩子，
 * 而用例那边又是 vitest 的别名）——要用 shared 的东西一律相对路径 + `.ts` 后缀，
 * 而且只 import 本身**没有运行时 import** 的文件。
 */
import { lookupKey } from '../shared/lookup.ts'
import type { LookupKind } from '../shared/types.ts'
import type { CaseSpec } from './m4-7-cases.ts'

// ---------------------------------------------------------------------------
// 价目与上限
// ---------------------------------------------------------------------------

export interface ModelPrice {
  model: string
  /** 美元 / 百万输入 token */
  inPerM: number
  /** 美元 / 百万输出 token（推理 token 也按输出计） */
  outPerM: number
  why: string
  /**
   * 推理型模型（M4-7 第一轮实测：发 max_tokens 会 400，provider 换成 max_completion_tokens）。
   * 只影响最坏花费的估算：推理分支的上限是 `EXPLAIN_REASONING_MAX_TOKENS`（6000），不是 4500。
   */
  reasoning?: boolean
}

/**
 * ⚠️ 写死的价目表（TDD §7.4a 一）。**过期了重查官方页面，不凭记忆改。**
 * 来源：OpenAI 官方 https://developers.openai.com/api/docs/pricing ，2026-11-25 查，Standard 档。
 */
export const PRICES_SOURCE = 'https://developers.openai.com/api/docs/pricing'
export const PRICES_CHECKED_AT = '2026-11-25'

export const MODELS: readonly ModelPrice[] = [
  { model: 'gpt-4o', inPerM: 2.5, outPerM: 10, why: 'Xixi 现在用的，基线' },
  { model: 'gpt-4o-mini', inPerM: 0.15, outPerM: 0.6, why: 'OpenAI 预设的默认值' },
  { model: 'gpt-4.1-mini', inPerM: 0.4, outPerM: 1.6, why: '非推理、便宜的中间档' },
  { model: 'gpt-5.6-luna', inPerM: 0.2, outPerM: 1.2, why: '最新一代最便宜的；同时验兼容性', reasoning: true },
  { model: 'gpt-5.6-terra', inPerM: 2, outPerM: 12, why: '最新一代中档，看质量上限；2026-11-27 定为默认推荐', reasoning: true },
]

/**
 * 整次对比的硬上限（美元）。Xixi 定：原 $1，2026-11-25 同日放宽到 $1.5
 * （最坏估算 $0.998 太贴线）。**脚本不许自己放宽**：超了就拒跑，说清差多少。
 */
export const BUDGET_CAP_USD = 1.5

/** 最坏情况的输入估值（每篇）。TDD 定的是 2,000；实际估出来更大时取大的（`worstInputTokens`） */
export const WORST_INPUT_FLOOR = 2000
/** 常规估算（PRD §9.2）：每篇约 1,500 入 + 2,500 出 */
export const TYPICAL_INPUT_TOKENS = 1500
export const TYPICAL_OUTPUT_TOKENS = 2500

export function priceOf(model: string): ModelPrice {
  const p = MODELS.find((m) => m.model === model)
  if (!p) throw new Error(`价目表里没有 ${model}`)
  return p
}

export function costUsd(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.inPerM + outputTokens * price.outPerM) / 1_000_000
}

/**
 * 按字符**往高了**估输入 token：非 ASCII（汉字、全角标点、IPA）每个按 1 个算，
 * ASCII 每 3 个按 1 个算，再加每条消息的固定开销。真实分词器通常更省——这里要的是上界。
 */
export function estimateInputTokens(system: string, user: string): number {
  let tokens = 16 // 两条消息的角色 / 分隔开销，往高了给
  for (const ch of system + user) tokens += ch.charCodeAt(0) < 128 ? 1 / 3 : 1
  return Math.ceil(tokens)
}

/** 最坏情况下这一篇按多少输入算：TDD 定的 2,000 和实际估值取大的 */
export function worstInputTokens(estimate: number): number {
  return Math.max(WORST_INPUT_FLOOR, estimate)
}

export interface PlannedPiece {
  model: string
  caseId: number
  /** `estimateInputTokens` 的结果 */
  inputEstimate: number
}

export interface BudgetRow {
  model: string
  pieces: number
  typicalUsd: number
  worstUsd: number
}

export interface BudgetPlan {
  rows: BudgetRow[]
  typicalUsd: number
  worstUsd: number
  /** 续跑时已经花掉的（按实际 usage 算） */
  spentUsd: number
  capUsd: number
  /** spent + worst ≤ cap */
  ok: boolean
  /** 超了多少（ok 时是 0） */
  overByUsd: number
}

/** 开跑前的上限检查：已花的 + 剩下的全部按最坏算，超过上限就不许跑 */
/** 这个模型每篇最坏输出多少 token：推理型模型按推理分支的上限算（v2.1-M4-7） */
export function worstOutputTokens(model: string, maxOutputTokens: number, reasoningMaxOutputTokens: number): number {
  return priceOf(model).reasoning ? reasoningMaxOutputTokens : maxOutputTokens
}

export function planBudget(
  pieces: readonly PlannedPiece[],
  maxOutputTokens: number,
  spentUsd = 0,
  capUsd = BUDGET_CAP_USD,
  /** 推理型模型的每篇上限（`EXPLAIN_REASONING_MAX_TOKENS`）。不给 = 和 maxOutputTokens 一样 */
  reasoningMaxOutputTokens = maxOutputTokens,
): BudgetPlan {
  const rows: BudgetRow[] = []
  for (const { model } of MODELS) {
    const mine = pieces.filter((p) => p.model === model)
    if (mine.length === 0) continue
    const price = priceOf(model)
    rows.push({
      model,
      pieces: mine.length,
      typicalUsd: mine.length * costUsd(price, TYPICAL_INPUT_TOKENS, TYPICAL_OUTPUT_TOKENS),
      worstUsd: mine.reduce(
        (s, p) =>
          s + costUsd(price, worstInputTokens(p.inputEstimate), worstOutputTokens(model, maxOutputTokens, reasoningMaxOutputTokens)),
        0,
      ),
    })
  }
  const typicalUsd = rows.reduce((s, r) => s + r.typicalUsd, 0)
  const worstUsd = rows.reduce((s, r) => s + r.worstUsd, 0)
  const total = spentUsd + worstUsd
  return {
    rows,
    typicalUsd,
    worstUsd,
    spentUsd,
    capUsd,
    ok: total <= capUsd,
    overByUsd: total > capUsd ? total - capUsd : 0,
  }
}

/**
 * 跑的过程中的第二道闸。开跑前的检查用的是**估值**，真实输入万一比估的多，
 * 这里按"已花的（实际）+ 在飞的（按最坏预留）+ 这一篇（按最坏）"再卡一次，超了这一篇就不发。
 */
export class BudgetGuard {
  private spent: number
  private reserved = 0

  constructor(
    spentUsd: number,
    private readonly capUsd: number = BUDGET_CAP_USD,
  ) {
    this.spent = spentUsd
  }

  /** 预留这一篇的最坏花费；放不下就返回 false，调用方这一篇不发 */
  reserve(worstUsd: number): boolean {
    if (this.spent + this.reserved + worstUsd > this.capUsd + 1e-9) return false
    this.reserved += worstUsd
    return true
  }

  /** 这一篇跑完：退掉预留，记上实际花费 */
  settle(worstUsd: number, actualUsd: number): void {
    this.reserved = Math.max(0, this.reserved - worstUsd)
    this.spent += actualUsd
  }

  get spentUsd(): number {
    return this.spent
  }
}

// ---------------------------------------------------------------------------
// 请求体：唯一偏离产品的一处
// ---------------------------------------------------------------------------

/**
 * 往请求体里加 `stream_options.include_usage: true`（Xixi 同意，**只在脚本里**，TDD §7.4a 三）。
 * 不加的话流式拿不到 token 数。其余字段一个不动——要比的就是产品发的那个请求。
 * 不是 JSON / 不是流式请求时原样返回。
 */
export function withUsage(body: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { stream?: unknown }).stream !== true) {
    return body
  }
  return JSON.stringify({ ...(parsed as object), stream_options: { include_usage: true } })
}

// ---------------------------------------------------------------------------
// 原始 SSE：旁路观察，**不复用**产品的 SseParser（拿被测件去观察被测件，它错了报告跟着错）
// ---------------------------------------------------------------------------

export interface Usage {
  promptTokens: number
  completionTokens: number
  /** `completion_tokens_details.reasoning_tokens`，供应商不给就是 null */
  reasoningTokens: number | null
}

export interface RawSse {
  payloads: number
  sawDone: boolean
  /** 整条流里最后一个非空的 finish_reason（同探针 A：usage 那一片可能排在它后面） */
  finishReason: string | null
  usage: Usage | null
}

export function parseRawSse(text: string): RawSse {
  const payloads = text
    .split(/\r\n|\n|\r/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))

  let finishReason: string | null = null
  let usage: Usage | null = null
  for (const p of payloads) {
    if (p === '[DONE]') continue
    let data: {
      choices?: Array<{ finish_reason?: unknown }>
      usage?: {
        prompt_tokens?: unknown
        completion_tokens?: unknown
        completion_tokens_details?: { reasoning_tokens?: unknown } | null
      } | null
    }
    try {
      data = JSON.parse(p)
    } catch {
      continue
    }
    const r = data?.choices?.[0]?.finish_reason
    if (typeof r === 'string' && r !== '') finishReason = r
    const u = data?.usage
    if (u && typeof u.prompt_tokens === 'number' && typeof u.completion_tokens === 'number') {
      const rt = u.completion_tokens_details?.reasoning_tokens
      usage = {
        promptTokens: u.prompt_tokens,
        completionTokens: u.completion_tokens,
        reasoningTokens: typeof rt === 'number' ? rt : null,
      }
    }
  }
  return { payloads: payloads.length, sawDone: payloads.includes('[DONE]'), finishReason, usage }
}

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/** 同 openai-compatible.ts 的 KEY_SHAPED。provider 的报错已经抹过一遍，这里是第二道 */
const KEY_SHAPED = /\b(?:sk|pk|api|key|token)[-_][A-Za-z0-9_-]{8,}/gi

export function redact(s: string, apiKey = ''): string {
  let out = s
  if (apiKey.length >= 8) out = out.split(apiKey).join('<redacted>')
  return out.replace(KEY_SHAPED, '<redacted>').slice(0, 500)
}

// ---------------------------------------------------------------------------
// 收藏词：照产品的口径排除当前词
// ---------------------------------------------------------------------------

/**
 * 同 `recentVocabTerms(db, exclude)` 的排除口径：比较走 `lookupKey`（大小写、空白、两端标点都不算差别）。
 * 产品还会排除折叠前的原样（went / go）；这 8 个词条本身就是原型，只有一个要排除。
 */
export function excludeCurrent(vocab: readonly string[], term: string): string[] {
  const skip = lookupKey(term)
  return vocab.filter((v) => lookupKey(v) !== skip)
}

// ---------------------------------------------------------------------------
// 机检（只是提示，不替代人读）
// ---------------------------------------------------------------------------

export interface Checks {
  /** 非空行数——机检按它比长度区间（空行多少因模型而异，不该算进"写了多少"） */
  lines: number
  /** 原样的行数（含空行），卡片上实际占的高度更接近它 */
  rawLines: number
  chars: number
  lengthOk: boolean
  /** 有没有「在这个视频里」那一节 */
  videoSection: boolean
  /** 该有的有、不该有的（搜索框查的）没有 */
  videoSectionOk: boolean
  /** 有没有 Markdown 表格的分隔行 `| --- |` */
  table: boolean
  /** 前 3 行里词条自己的 `/…/` 音标（主词条不许给）；没有是 null。句子类不查 */
  mainIpa: string | null
  /** 和「关于我」连续 12 个字以上重合的那一段；没有是 null */
  aboutMeEcho: string | null
  /** 正文里出现的【…】标记；没有是 null（v2.1-M4-7） */
  bracketMarker?: string | null
  /** 正文里和提示词说明原文重合的那一段；没有是 null（v2.1-M4-7） */
  instructionEcho?: string | null
  /** 模型写给自己的说明（「故不写」「不给音标」……）那一行；没有是 null（v2.1-M4-7） */
  metaNote?: string | null
  /** 正文里提到了哪些收藏词 */
  recentMentioned: string[]
  /** 有没有「你之前查过」这个引子 */
  recentLead: boolean
  /** 不达标的项，按 §7.4a 四 第一轮的顺序（报错和截断由记录本身给，不在这里） */
  flags: string[]
}

/** 连续多少个字重合算"复述「关于我」"（TDD §7.4a 三） */
export const ABOUT_ME_ECHO_CHARS = 12

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 一行去掉前面的编号、符号、粗体、emoji，看它是不是以「在这个视频里」开头 */
/**
 * 一行是不是「在这个视频里」那一节的**小标题**（v2.1-M4-7 收紧：只认这个小标题）。
 * 去掉前面的编号 / 符号 / 粗体 / emoji 之后，要么整行就是它（`**在这个视频里**`、`8. 在这个视频里：`），
 * 要么是粗体标题后面直接跟冒号和正文（`**在这个视频里**：博主…`）。
 * 正文里顺口说一句"在这个视频里，博主……"不算；自造的「【视频相关讲解】」也不算（它会被"漏标记"那项标出来）。
 */
function isVideoSectionLine(line: string): boolean {
  const t = line.replace(/^[^\p{L}]+/u, '').trim()
  // `【在这个视频里】` 也算写了这一节（第一轮 4.1-mini #5）；方括号本身由"漏标记"那项另外标
  return /^在这个视频里(?:\*\*|】)?\s*[:：]?\s*(?:\*\*)?$/.test(t) || /^在这个视频里(?:\*\*|】)\s*[:：]/.test(t)
}

/** Markdown 表格的分隔行：`| --- | :---: |`、`---|---` 都算 */
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/m

/**
 * 前 3 行里的主词条音标。两种写法都算：
 *   · 词条（可能带粗体）后面紧跟 `/…/`：`special /ˈspeʃəl/`、`**acute** /əˈkjuːt/`；
 *   · 一行以 `/…/` 开头（前面最多是符号 / 「美式」「音标」之类的标签）。
 * 不规则变化形式（`credentials /…/`）和逐词音标（`domain /…/`）不会命中第一种，
 * 因为它们紧跟的不是**整个词条**；落在第二种里的，人读时再判（机检只是提示）。
 *
 * ⚠️ 斜杠里**至少要有一个音标符号**（v2.1-M4-7 补）：第一轮 4o 写了 `**credential /credentials/**`，
 * 那个斜杠是"或"，不是音标，被误报了一次。
 */
function findMainIpa(text: string, term: string): string | null {
  const head = text.split(/\r\n|\n|\r/).filter((l) => l.trim() !== '').slice(0, 3)
  const afterTerm = new RegExp(`${escapeRe(term)}[*\\s]*[（(]?\\s*(/[^/\\n]{1,40}/)`, 'i')
  const leading = /^[\s*\u{1F1FA}\u{1F1F8}]*(?:美式)?\s*(?:IPA|音标|发音)?\s*[:：]?\s*(\/[^/\n]{1,40}\/)/u
  for (const line of head) {
    const a = afterTerm.exec(line)
    if (a && IPA_SYMBOL.test(a[1])) return line.trim()
    const b = leading.exec(line)
    if (b && IPA_SYMBOL.test(b[1])) return line.trim()
  }
  return null
}

/** 音标里才会出现的符号（重音、长音、ə ɪ æ ʃ……）。纯 ASCII 的 `/credentials/` 不算音标 */
const IPA_SYMBOL = /[ˈˌːəɪʊʌæɑɒɔɛɜθðʃʒŋɡɚɝɾʧʤ]/u

// ---------------------------------------------------------------------------
// 漏指令：正文里出现【…】标记，或者提示词里的说明原文（v2.1-M4-7，Xixi 2026-11-26 要求）
// ---------------------------------------------------------------------------

/** 连续多少个字和提示词说明重合算"漏了说明原文" */
export const INSTRUCTION_ECHO_CHARS = 12
/** 一段重合里至少要有多少个汉字——英文例子（`acute ←————→ chronic`）照抄不算漏说明 */
const INSTRUCTION_ECHO_MIN_CJK = 8

/**
 * 拿来比对的"说明原文"：system 全文 + user 消息里那几行括号说明（收藏词 / 关于我 / 在这个视频里）。
 * 先去掉**规定模型就该这么写**的部分，免得照做也被标成漏：
 *   · 「…」里的规定措辞（「这个说法不太自然，更常见的是 X」「你之前查过 X」「AI 生成」）；
 *   · `…` 里的格式样子、**…** 里的小标题（「高频搭配」「在这个视频里」……）；
 *   · 【…】标记（另一项单独查）。
 * 数据行（【词条】【前后】下面的字幕、收藏词本身、关于我本身）不算说明，不拿来比。
 */
export function instructionTextOf(system: string, user: string): string {
  const notes = user
    .split(/\r\n|\n|\r/)
    .filter((l) => l.startsWith('（') && !l.startsWith('（前）') && !l.startsWith('（后）'))
  return [system, ...notes]
    .join('\n')
    .replace(/「[^」]*」/g, '\n')
    .replace(/`[^`]*`/g, '\n')
    .replace(/\*\*[^*]*\*\*/g, '\n')
    .replace(/【[^】]*】/g, '\n')
}

const CJK = /[\u4e00-\u9fff]/u

/** 正文里和说明原文连续重合 ≥ 12 个字（其中 ≥ 8 个汉字）的第一段；没有是 null */
function findInstructionEcho(text: string, instructions: string): string | null {
  const chars = Array.from(instructions)
  for (let i = 0; i + INSTRUCTION_ECHO_CHARS <= chars.length; i++) {
    const window = chars.slice(i, i + INSTRUCTION_ECHO_CHARS)
    if (window.includes('\n')) continue
    if (window.filter((c) => CJK.test(c)).length < INSTRUCTION_ECHO_MIN_CJK) continue
    if (!text.includes(window.join(''))) continue
    let j = i + INSTRUCTION_ECHO_CHARS
    while (j < chars.length && chars[j] !== '\n' && text.includes(chars.slice(i, j + 1).join(''))) j++
    return chars.slice(i, j).join('')
  }
  return null
}

/**
 * 模型写给自己的说明（不是提示词原文，是它对要求的转述）。第一轮里实际出现过的：
 * 4.1-mini college 末尾「AI 生成，不给音标。」、credential「（无具体视频句子，故不写）」。
 * ⚠️ 这是一张**看过才加**的短名单，抓不全转述；漏网的靠人读（清单里有这一项）。
 */
const META_NOTE = /(?:按|根据|依照)(?:要求|提示|规则|说明)|故不写|不给音标|(?:本节|此节|这一节|该节)(?:省略|略去|跳过|不写)|此处省略/

function findMetaNote(text: string): string | null {
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (META_NOTE.test(line)) return line.trim().slice(0, 60)
  }
  return null
}

/** 正文里的第一个【…】标记（提示词的输入标记、或模型自造的「【视频相关讲解】」）；没有是 null */
function findBracketMarker(text: string): string | null {
  return /【[^】\n]{1,20}】/.exec(text)?.[0] ?? null
}

function findAboutMeEcho(text: string, aboutMe: string): string | null {
  const chars = Array.from(aboutMe)
  for (let i = 0; i + ABOUT_ME_ECHO_CHARS <= chars.length; i++) {
    const piece = chars.slice(i, i + ABOUT_ME_ECHO_CHARS).join('')
    if (!piece.trim()) continue
    if (text.includes(piece)) {
      // 往后延，报出整段重合的部分，人读时一眼看得到复述了多少
      let j = i + ABOUT_ME_ECHO_CHARS
      while (j < chars.length && text.includes(chars.slice(i, j + 1).join(''))) j++
      return chars.slice(i, j).join('')
    }
  }
  return null
}

function findRecentMentioned(text: string, vocab: readonly string[]): string[] {
  return vocab.filter((v) => new RegExp(`(?<![A-Za-z])${escapeRe(v)}`, 'i').test(text))
}

export function machineCheck(
  text: string,
  spec: Pick<CaseSpec, 'term' | 'kind' | 'source' | 'lengthRange'>,
  ctx: { aboutMe: string; recentVocab: readonly string[]; instructions?: string },
): Checks {
  const all = text.split(/\r\n|\n|\r/)
  const nonEmpty = all.filter((l) => l.trim() !== '')
  const lines = nonEmpty.length
  const [min, max] = spec.lengthRange
  const lengthOk = lines >= min && lines <= max

  const videoSection = nonEmpty.some(isVideoSectionLine)
  const videoSectionOk = videoSection === (spec.source === 'video')
  const table = TABLE_SEPARATOR.test(text)
  const mainIpa = spec.kind === 'sentence' ? null : findMainIpa(text, spec.term)
  const aboutMeEcho = ctx.aboutMe ? findAboutMeEcho(text, ctx.aboutMe) : null
  const recentMentioned = findRecentMentioned(text, ctx.recentVocab)
  const recentLead = /你之前查过/.test(text)
  const bracketMarker = findBracketMarker(text)
  const instructionEcho = ctx.instructions ? findInstructionEcho(text, ctx.instructions) : null
  const metaNote = findMetaNote(text)

  const flags: string[] = []
  if (!lengthOk) flags.push(`长度 ${lines} 行（应 ${min}~${max}）`)
  if (!videoSectionOk) {
    flags.push(spec.source === 'video' ? '缺「在这个视频里」' : '不该有「在这个视频里」却写了')
  }
  if (mainIpa) flags.push('前 3 行有主词条音标')
  if (aboutMeEcho) flags.push('复述「关于我」')
  if (table) flags.push('有 Markdown 表格')
  if (bracketMarker) flags.push(`正文里有标记 ${bracketMarker}`)
  if (instructionEcho) flags.push('漏了提示词原文')
  if (metaNote) flags.push('正文里有写给自己的说明')

  return {
    lines,
    rawLines: all.length,
    chars: Array.from(text).length,
    lengthOk,
    videoSection,
    videoSectionOk,
    table,
    mainIpa,
    aboutMeEcho,
    bracketMarker,
    instructionEcho,
    metaNote,
    recentMentioned,
    recentLead,
    flags,
  }
}

// ---------------------------------------------------------------------------
// 记录与 summary
// ---------------------------------------------------------------------------

export type PieceStatus = 'ok' | 'truncated' | 'error'

export interface PieceRecord {
  model: string
  caseId: number
  term: string
  kind: LookupKind
  status: PieceStatus
  httpStatus: number | null
  /** LlmError 的 code（`LLM_TRUNCATED` / `LLM_BAD_REQUEST` …）；不是 LlmError 时是异常名 */
  errorCode: string | null
  /** 脱敏过的报错说明 */
  errorMessage: string | null
  /** 旁路读原始 SSE 得到的（同探针 A），不经过 provider 的解析 */
  finishReason: string | null
  usage: Usage | null
  firstChunkMs: number | null
  /**
   * 第一个原始字节（含只带 role 的空分片）距这一篇开始多久（v2.1-M4-7 第二轮后加；老记录没有）。
   * 和 firstChunkMs 差得多 = 推理期间先发了字节；两者几乎相等 = 推理期间一个字节都没有。
   */
  firstByteMs?: number | null
  totalMs: number
  /** 按实际 usage 算；拿不到 usage 时见 costBasis */
  costUsd: number
  /** 'usage' = 按实际 token；'none' = 没收到 200（没计费）；'worst' = 收到 200 但没拿到 usage，按最坏记 */
  costBasis: 'usage' | 'none' | 'worst'
  text: string
  checks: Checks
  /** 正文文件，相对输出目录 */
  file: string
  at: string
  /**
   * 这一篇实际发了几次请求、每次用的哪个上限字段、回了什么状态（v2.1-M4-7 加）。
   * provider 碰到"改用 max_completion_tokens"的 400 会换字段重发一次——这里证明它在真 OpenAI 上真的发生了。
   * 第一轮真调（20261126-095822）的 summary.json 没有这个字段，所以是可选的。
   */
  requests?: RequestAttempt[]
}

export interface RequestAttempt {
  tokenField: string | null
  status: number | null
}

/** `max_tokens → 400，max_completion_tokens → 200` 这样一行 */
export function attemptsText(r: Pick<PieceRecord, 'requests'>): string {
  if (!r.requests || r.requests.length === 0) return '—'
  return r.requests.map((a) => `${a.tokenField ?? '?'} → ${a.status ?? '没连上'}`).join('，')
}

export interface SummaryMeta {
  createdAt: string
  promptVersion: number
  /** 两份 system 的 sha256 前 16 位，以后对得上是哪一版提示词生成的 */
  systemHash: string
  maxTokens: number
  capUsd: number
  pricesSource: string
  pricesCheckedAt: string
  aboutMe: string
  recentVocab: readonly string[]
  cases: readonly CaseSpec[]
}

export interface Summary {
  version: 1
  meta: SummaryMeta
  records: PieceRecord[]
}

/** 续跑时哪些（模型, 用例）算做完了：拿到了正文的（写完或截断）。报错的会重跑 */
export function isDone(r: PieceRecord): boolean {
  return r.status !== 'error'
}

/** 同一个（模型, 用例）只留最新的一条 */
export function upsertRecord(records: PieceRecord[], rec: PieceRecord): PieceRecord[] {
  return [...records.filter((r) => !(r.model === rec.model && r.caseId === rec.caseId)), rec]
}

export function slugOf(term: string): string {
  const s = term
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return s.slice(0, 40).replace(/-+$/, '') || 'term'
}

export function pieceFile(model: string, spec: Pick<CaseSpec, 'id' | 'term'>): string {
  return `${model}/${spec.id}-${slugOf(spec.term)}.md`
}

const usd = (n: number) => `$${n.toFixed(4)}`
const sec = (ms: number | null) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)}s`)

function endOf(r: PieceRecord): string {
  if (r.status === 'error') return `❌ ${r.errorCode ?? '报错'}${r.httpStatus ? ` ${r.httpStatus}` : ''}`
  if (r.status === 'truncated') return `✂️ ${r.finishReason ?? 'truncated'}`
  return r.finishReason ?? '（无 finish_reason）'
}

function tokensOf(r: PieceRecord): string {
  if (!r.usage) return '—'
  const rt = r.usage.reasoningTokens ? `（推理 ${r.usage.reasoningTokens}）` : ''
  return `${r.usage.promptTokens} 入 / ${r.usage.completionTokens} 出${rt}`
}

/** 机检总表里一格的内容：短，能一眼扫完 */
function cellOf(r: PieceRecord | undefined): string {
  if (!r) return '（没跑）'
  if (r.status === 'error') return `❌ ${r.httpStatus ?? r.errorCode ?? ''}`
  const marks: string[] = []
  if (r.status === 'truncated') marks.push('✂️')
  if (!r.checks.lengthOk) marks.push('📏')
  if (!r.checks.videoSectionOk) marks.push('🎬')
  if (r.checks.mainIpa) marks.push('🔤')
  if (r.checks.aboutMeEcho) marks.push('🪞')
  if (leaked(r)) marks.push('🗒')
  if (r.checks.table) marks.push('▦')
  return `${r.checks.lines} 行${marks.length ? ` ${marks.join('')}` : ' ✅'}`
}

const LEGEND =
  '图例：✂️ 撞上限 / 被打断 · 📏 长度不在区间 · 🎬「在这个视频里」该有没有 / 不该有却有 · ' +
  '🔤 前 3 行有主词条音标 · 🪞 复述「关于我」 · 🗒 正文漏了【…】标记 / 提示词原文 / 写给自己的说明 · ▦ Markdown 表格 · ❌ 报错（后面是 HTTP 状态）'

/** 漏指令：正文里有【…】标记、或和提示词说明原文重合 */
function leaked(r: PieceRecord): boolean {
  return !!(r.checks.bracketMarker || r.checks.instructionEcho || r.checks.metaNote)
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

function modelsIn(summary: Summary): string[] {
  const seen = new Set(summary.records.map((r) => r.model))
  return MODELS.map((m) => m.model).filter((m) => seen.has(m))
}

function recordOf(summary: Summary, model: string, caseId: number): PieceRecord | undefined {
  return summary.records.find((r) => r.model === model && r.caseId === caseId)
}

/** 某个模型的统计（summary 每个模型一行；挑候选时也用它） */
export interface ModelStats {
  model: string
  done: number
  errors: number
  truncated: number
  lengthOk: number
  videoOk: number
  mainIpa: number
  aboutMeEcho: number
  table: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  costUsd: number
  firstChunkMedianMs: number | null
  /** 第一个原始字节的中位数（老记录没有时是 null） */
  firstByteMedianMs: number | null
  /** 换过上限字段的篇数（发了不止一次请求） */
  swapped: number
  /** 正文漏了【…】标记或提示词原文的篇数 */
  leak: number
}

export function statsOf(summary: Summary, model: string): ModelStats {
  const rs = summary.records.filter((r) => r.model === model)
  const ok = rs.filter((r) => r.status !== 'error')
  return {
    model,
    done: ok.length,
    errors: rs.length - ok.length,
    truncated: rs.filter((r) => r.status === 'truncated').length,
    lengthOk: ok.filter((r) => r.checks.lengthOk).length,
    videoOk: ok.filter((r) => r.checks.videoSectionOk).length,
    mainIpa: ok.filter((r) => r.checks.mainIpa).length,
    aboutMeEcho: ok.filter((r) => r.checks.aboutMeEcho).length,
    table: ok.filter((r) => r.checks.table).length,
    inputTokens: rs.reduce((s, r) => s + (r.usage?.promptTokens ?? 0), 0),
    outputTokens: rs.reduce((s, r) => s + (r.usage?.completionTokens ?? 0), 0),
    reasoningTokens: rs.reduce((s, r) => s + (r.usage?.reasoningTokens ?? 0), 0),
    costUsd: rs.reduce((s, r) => s + r.costUsd, 0),
    firstChunkMedianMs: median(
      ok.map((r) => r.firstChunkMs).filter((x): x is number => x !== null),
    ),
    firstByteMedianMs: median(
      ok.map((r) => r.firstByteMs ?? null).filter((x): x is number => x !== null),
    ),
    swapped: rs.filter((r) => (r.requests?.length ?? 0) > 1).length,
    leak: ok.filter(leaked).length,
  }
}

/**
 * summary.md。`pick` 给了两个模型时，最前面加「候选并排」（§7.4a 四 3）：
 * 每个用例一行、两个候选各占一列。
 */
export function renderSummaryMd(summary: Summary, pick?: readonly [string, string]): string {
  const { meta } = summary
  const models = modelsIn(summary)
  const out: string[] = []

  out.push(`# M4-7 模型对比 · summary`, '')
  out.push(
    `生成于 ${meta.createdAt} · PROMPT_VERSION ${meta.promptVersion} · system ${meta.systemHash} · ` +
      `max_tokens ${meta.maxTokens} · 上限 $${meta.capUsd} · 价目 ${meta.pricesCheckedAt}（${meta.pricesSource}）`,
    '',
    '> 机检只是提示，**不替代人读**（TDD §7.4a 四）。第一轮按 报错 → 截断 → 长度 → 「在这个视频里」→ 主词条音标 → 复述「关于我」挑候选，同档再看花费和首片用时。',
    '',
  )

  if (pick) {
    const [a, b] = pick
    out.push(`## 候选并排：${a} vs ${b}`, '')
    out.push(`| # | 词条 | ${a} | ${b} |`, '|---|---|---|---|')
    for (const c of meta.cases) {
      const cell = (m: string) => {
        const r = recordOf(summary, m, c.id)
        if (!r) return '（没跑）'
        const flags = r.status === 'error' ? [] : r.checks.flags
        return [
          endOf(r),
          r.status === 'error' ? redactCell(r.errorMessage ?? '') : `${r.checks.lines} 行`,
          tokensOf(r),
          usd(r.costUsd),
          flags.length ? flags.join('；') : '机检无标记',
          `[正文](${r.file})`,
        ].join('<br>')
      }
      out.push(`| ${c.id} | ${cellText(c.term)} | ${cell(a)} | ${cell(b)} |`)
    }
    out.push('', `两篇上下放在一起对着读：\`pair/\` 目录（每个用例一个文件）。`, '')
  }

  out.push(`## 机检总表（模型 × 用例）`, '', LEGEND, '')
  out.push(
    `| 模型 | ${meta.cases.map((c) => `${c.id} ${cellText(shortTerm(c.term))}`).join(' | ')} |`,
    `|---|${meta.cases.map(() => '---').join('|')}|`,
  )
  for (const m of models) {
    out.push(`| ${m} | ${meta.cases.map((c) => cellOf(recordOf(summary, m, c.id))).join(' | ')} |`)
  }
  out.push('')

  out.push(`## 每个模型`, '')
  out.push(
    '| 模型 | 完成 | 报错 | 撞上限 | 长度达标 | 「在这个视频里」对 | 主词条音标 | 复述关于我 | 表格 | 漏指令 | 换字段 | 输入 tok | 输出 tok | 推理 tok | 花费 | 首字节中位数 | 首片中位数 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  )
  let total = 0
  for (const m of models) {
    const s = statsOf(summary, m)
    total += s.costUsd
    out.push(
      `| ${m} | ${s.done} | ${s.errors} | ${s.truncated} | ${s.lengthOk}/${s.done} | ${s.videoOk}/${s.done} | ` +
        `${s.mainIpa} | ${s.aboutMeEcho} | ${s.table} | ${s.leak} | ${s.swapped} | ${s.inputTokens} | ${s.outputTokens} | ${s.reasoningTokens} | ` +
        `${usd(s.costUsd)} | ${sec(s.firstByteMedianMs)} | ${sec(s.firstChunkMedianMs)} |`,
    )
  }
  out.push('', `合计花费 **${usd(total)}**（按实际 usage；没拿到 usage 的按最坏记，见各篇的 costBasis）。`, '')

  const errors = summary.records.filter((r) => r.status === 'error')
  if (errors.length) {
    out.push(`## 报错明细`, '')
    for (const r of errors) {
      out.push(
        `- **${r.model}** #${r.caseId} ${r.term}：HTTP ${r.httpStatus ?? '—'} · ${r.errorCode ?? ''} · ${r.errorMessage ?? ''}`,
      )
    }
    out.push('')
  }

  out.push(`## 收藏词提到了哪些`, '')
  out.push(`| 模型 | ${meta.cases.map((c) => String(c.id)).join(' | ')} |`, `|---|${meta.cases.map(() => '---').join('|')}|`)
  for (const m of models) {
    const cells = meta.cases.map((c) => {
      const r = recordOf(summary, m, c.id)
      if (!r || r.status === 'error') return '—'
      const lead = r.checks.recentLead ? '「你之前查过」' : ''
      return r.checks.recentMentioned.length ? `${lead}${r.checks.recentMentioned.join(', ')}` : lead || '—'
    })
    out.push(`| ${m} | ${cells.join(' | ')} |`)
  }
  out.push('')
  return out.join('\n')
}

/** 表格单元格里不能有 `|` 和换行 */
function cellText(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}
function redactCell(s: string): string {
  return cellText(s).slice(0, 120)
}
function shortTerm(term: string): string {
  return term.length > 18 ? `${term.slice(0, 16)}…` : term
}

/** 第二轮人读的勾选框（§7.4 末尾那张清单 + §7.4a 的用例要点） */
export function checklistOf(spec: CaseSpec): string[] {
  const items = [
    spec.source === 'video'
      ? '写了「在这个视频里」，而且真的结合了【视频】【原句】【前后】'
      : '**没有**「在这个视频里」那一节（搜索框查的，没给视频信息）',
    spec.kind === 'sentence' ? '用上了【前后】（不是只看这一句）' : '开头先定核心感觉，后面每个义项都回扣它',
    spec.kind === 'sentence' ? '音标只挑了 2~4 个难词，注明「AI 生成」' : '没有重复主词条音标',
    '没有复述「关于我」；用到时是挑了贴近的例子',
    '收藏词：能自然对照的对照了，无关的没硬凑',
    `长度合适（${spec.lengthRange[0]}~${spec.lengthRange[1]} 行），没注水`,
    '没有 Markdown 表格 / # 标题；例句英文一行紧跟中文一行',
    spec.kind === 'sentence'
      ? '没有把提示词里的说明或【…】标记写进正文'
      : '「中文母语者常见错误」是真的会犯的错（没有就整节不写，不是编一个）；没有把提示词说明或【…】标记写进正文',
    `本用例要看的：${spec.focus}`,
  ]
  return items.map((s) => `- [ ] ${s}`)
}

/** 每篇的 Markdown：记录 + 机检 + 勾选框 + 正文 */
export function renderPieceMd(r: PieceRecord, spec: CaseSpec): string {
  const c = r.checks
  return [
    `# ${r.model} · #${spec.id} ${spec.term}`,
    '',
    `| | |`,
    `|---|---|`,
    `| kind | ${spec.kind}（${spec.source === 'search' ? '搜索框' : '视频里'}） |`,
    `| 结束 | ${endOf(r)} |`,
    `| HTTP | ${r.httpStatus ?? '—'} |`,
    `| 请求 | ${attemptsText(r)} |`,
    ...(r.status === 'error' ? [`| 报错 | ${redactCell(r.errorMessage ?? '')} |`] : []),
    `| token | ${tokensOf(r)} |`,
    `| 花费 | ${usd(r.costUsd)}（${r.costBasis}） |`,
    `| 首字节 / 首片 / 总用时 | ${sec(r.firstByteMs ?? null)} / ${sec(r.firstChunkMs)} / ${sec(r.totalMs)} |`,
    `| 行数 | ${c.lines} 非空 / ${c.rawLines} 总（应 ${spec.lengthRange[0]}~${spec.lengthRange[1]}） · ${c.chars} 字 |`,
    `| 机检 | ${c.flags.length ? cellText(c.flags.join('；')) : '无标记'} |`,
    ...(c.mainIpa ? [`| 疑似主词条音标 | ${cellText(c.mainIpa)} |`] : []),
    ...(c.aboutMeEcho ? [`| 复述的「关于我」 | ${cellText(c.aboutMeEcho)} |`] : []),
    ...(c.bracketMarker ? [`| 正文里的标记 | ${cellText(c.bracketMarker)} |`] : []),
    ...(c.instructionEcho ? [`| 漏出的提示词原文 | ${cellText(c.instructionEcho)} |`] : []),
    ...(c.metaNote ? [`| 写给自己的说明 | ${cellText(c.metaNote)} |`] : []),
    `| 提到的收藏词 | ${c.recentMentioned.join(', ') || '—'}${c.recentLead ? '（用了「你之前查过」）' : ''} |`,
    '',
    `## 人读清单`,
    '',
    ...checklistOf(spec),
    '',
    `## 正文`,
    '',
    r.text || '（没有正文）',
    '',
  ].join('\n')
}

/** `pair/<用例>-<词条>.md`：两个候选的正文上下放在一起 */
export function renderPairMd(spec: CaseSpec, a: PieceRecord | undefined, b: PieceRecord | undefined, names: readonly [string, string]): string {
  const part = (name: string, r: PieceRecord | undefined) => [
    `## ${name}`,
    '',
    r
      ? `${endOf(r)} · ${r.status === 'error' ? '' : `${r.checks.lines} 行 · `}${tokensOf(r)} · ${usd(r.costUsd)} · 机检：${
          r.status === 'error' ? '—' : r.checks.flags.join('；') || '无标记'
        }`
      : '（没跑）',
    '',
    r?.text || '（没有正文）',
    '',
  ]
  return [
    `# #${spec.id} ${spec.term}（${spec.kind}）`,
    '',
    `要看的：${spec.focus}`,
    '',
    ...checklistOf(spec),
    '',
    ...part(names[0], a),
    '---',
    '',
    ...part(names[1], b),
  ].join('\n')
}

export function pairFile(spec: Pick<CaseSpec, 'id' | 'term'>): string {
  return `pair/${spec.id}-${slugOf(spec.term)}.md`
}
