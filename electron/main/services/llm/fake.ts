import type { LlmProviderKind } from '@shared/types'
import {
  ABOUT_ME_MARKER,
  ASR_MARKER,
  KIND_MARKER,
  NEIGHBORS_MARKER,
  RECENT_VOCAB_MARKER,
  TERM_MARKER,
  VIDEO_MARKER,
} from './prompt'
import { REASONING_FIRST_CHUNK_STALL_MS } from './stream'
import {
  LlmError,
  thinkingTimeoutMessage,
  truncatedError,
  type LlmProvider,
  type LlmRequest,
  type LlmStreamOptions,
} from './types'

/**
 * 离线替身，只给 E2E 用（SHADOW_FAKE_LLM）。
 * 和播放器、字幕来源一样：默认 E2E 必须离线、确定性、不花钱。
 *
 * 模式：
 *   ok    —— 永远返回合法 JSON
 *   flaky —— 第一次返回垃圾，第二次正常。用来在真实 UI 上验证「解析失败重试一次」
 *   bad   —— 永远返回垃圾。验证重试两次都失败时界面给出的是错误而不是空卡片
 *   auth  —— 直接抛 key 错误。验证错误提示链路
 */
export type FakeLlmMode = 'ok' | 'flaky' | 'bad' | 'auth'

/**
 * 流式替身的**脚本**（v2.1-M3-1，TDD §6.2）。
 *
 * ## 为什么非要能脚本化
 *
 * "边生成边显示"这件事，只有能**控制分片节奏**才验得到：
 * 一次性把全文交出来的替身，和真流式在最终文本上**完全一样**，
 * 于是"界面其实是等全文到齐才显示的"这个缺陷，用例一条都不会红。
 * M3-4 的三张截图（中间状态 / 取消后 / 卡住）全靠它。
 *
 * 四种坏情况也在这里造，因为它们在真网络上**撞不到**：
 * 第 N 片之后断、吐到一半挂住不动、一片都不发、立刻拒绝。
 */
export interface FakeStreamScript {
  /** 要吐的分片。不给就按被查的词现编一段（见 {@link fakeExplainText}） */
  chunks?: string[]
  /** 每片之前等多久（ms），默认 0 */
  delayMs?: number
  /** 吐完第几片（1-based）之后抛错；不给 = 不抛 */
  errorAfter?: number
  /** 抛哪个错，默认 `LLM_NETWORK`。配合 `errorAfter: 0` 就是"首片之前就失败" */
  errorCode?: 'LLM_NETWORK' | 'LLM_RATE_LIMIT' | 'LLM_AUTH' | 'LLM_QUOTA'
  /** 吐完第几片（1-based）之后挂住不动 —— 给"卡住"那条提示用 */
  stallAfter?: number
  /** 挂住多久，默认 10 分钟（= 比任何超时都长，等于永远不动） */
  stallHoldMs?: number
  /**
   * 吐完第几片（1-based）之后**撞上长度上限**：后面的不吐了，抛 `LLM_TRUNCATED`
   * （v2.1-M4-3）。和真实 provider 一样，异常在已交出的分片**之后**才抛。
   *
   * ⚠️ 这里只模拟"provider 判出来了"之后的样子，**判据本身**（finish_reason /
   * stop_reason 认哪几个）在 openai-compatible / anthropic 的单测里验。
   * 这个旋钮是给 e2e 证明**接线**的：半篇留在屏幕上、错误码对、库里没这一行。
   */
  truncateAfter?: number
  /**
   * 假装是推理型模型（v2.1-M4-7）：先回调 `opts.onThinking`，再等这么久（ms）才吐第一片。
   * 只为 e2e 证明「模型还在思考（已 X 秒）」那条**接线**（provider → explain-service → runner → IPC → 卡片）。
   * 判据本身（什么时候算推理分支、90 秒怎么算）在 openai-compatible 的单测里用真 provider 验。
   */
  thinkMs?: number
  /**
   * 假装推理型模型想满了 90 秒（v2.1-M4-7）：回调 `onThinking`、等 `thinkMs`（不给就不等）后一个字都不吐，抛 `LLM_THINKING_TIMEOUT`。
   * 只为 e2e 证明卡片上是「重新生成」、提醒样式。
   */
  thinkTimeout?: boolean
}

export class FakeLlmProvider implements LlmProvider {
  readonly kind: LlmProviderKind = 'openai-compatible'
  readonly model = 'fake-model'

  private calls = 0
  /** 流式单独计数：和 complete 的 calls 分开，否则 flaky 的"第几次"会互相串 */
  private streamCalls = 0

  constructor(
    private readonly mode: FakeLlmMode = 'ok',
    private readonly script: FakeStreamScript = {},
  ) {}

  async complete(req: LlmRequest): Promise<string> {
    // 补标点在查词**之前**发生，而且是每个视频一次。
    // 它刻意不走下面的 calls 计数：flaky/bad 这些模式描述的是"查词的模型行为"，
    // 让补标点去消耗第一次调用，会把 lookup 的重试用例整个搅乱。
    if (req.user.startsWith(ASR_MARKER)) {
      if (this.mode === 'auth') {
        throw new LlmError('LLM_AUTH', 'API key 被拒绝（401/403）。检查设置页里的 key 是否正确。')
      }
      if (this.mode === 'bad') return '抱歉，我没法处理这段文本。'
      return fakePunctuate(req.user.slice(ASR_MARKER.length))
    }

    this.calls++

    if (this.mode === 'auth') {
      throw new LlmError('LLM_AUTH', 'API key 被拒绝（401/403）。检查设置页里的 key 是否正确。')
    }
    if (this.mode === 'bad') return '抱歉，我没法用 JSON 回答。'
    if (this.mode === 'flaky' && this.calls === 1) {
      return '好的！这是结果：\n（这里本该是 JSON，但被截断了'
    }

    const term = extractMarker(req.user, TERM_MARKER) || 'unknown'
    const kind = extractMarker(req.user, KIND_MARKER)

    // 故意带上围栏和前后缀：真实模型经常这么干，解析层必须扛得住
    return [
      '好的，这是结果：',
      '```json',
      JSON.stringify(kind === 'sentence' ? sentencePayload(term) : wordPayload(term), null, 2),
      '```',
      '希望有帮助！',
    ].join('\n')
  }

  /**
   * 流式替身（v2.1-M3-1）。
   *
   * 模式在流式里的含义（和 `complete()` 刻意不完全一样，因为流式产出的是
   * **自由文本**，没有"JSON 不合法"这种失败）：
   *
   * | 模式 | 流式行为 | 验的是 |
   * |---|---|---|
   * | `ok`    | 按脚本一片片吐 | 边生成边显示 |
   * | `flaky` | **第一次一片都不发就抛 `LLM_NETWORK`**，第二次正常 | #28 的"首片之前重试一次就成功" |
   * | `bad`   | 一片都不发，然后正常结束 | "一个字都没产出"算失败（§6.2） |
   * | `auth`  | 立刻抛 `LLM_AUTH` | 这类错**不重试**（§6.6） |
   */
  async *stream(req: LlmRequest, opts: LlmStreamOptions = {}): AsyncIterable<string> {
    const attempt = ++this.streamCalls

    if (this.mode === 'auth') {
      throw new LlmError('LLM_AUTH', 'API key 被拒绝（401/403）。检查设置页里的 key 是否正确。')
    }
    if (this.script.thinkMs || this.script.thinkTimeout) opts.onThinking?.()
    // 先"想"thinkMs；配了 thinkTimeout 就想完直接抛（e2e 要能看到"点了重新生成 → 又在生成"那一段）
    if (this.script.thinkMs) await sleep(this.script.thinkMs, opts.signal)
    if (this.script.thinkTimeout) {
      throw new LlmError('LLM_THINKING_TIMEOUT', thinkingTimeoutMessage(REASONING_FIRST_CHUNK_STALL_MS))
    }
    if (this.mode === 'flaky' && attempt === 1) {
      throw new LlmError('LLM_NETWORK', '连不上供应商，检查接口地址和网络。')
    }
    // 一片都不发就结束 —— 上层必须把它当失败，而不是"空讲解"
    if (this.mode === 'bad') return

    const term = extractMarker(req.user, TERM_MARKER) || 'unknown'
    const kind = extractMarker(req.user, KIND_MARKER)
    const chunks =
      this.script.chunks ??
      chunkText(
        fakeExplainText(term, kind) + videoEcho(req.user) + recentVocabEcho(req.user) + aboutMeEcho(req.user),
      )

    for (let i = 0; i < chunks.length; i++) {
      if (this.script.delayMs) await sleep(this.script.delayMs, opts.signal)
      /*
        ⚠️ 每片之前都要看一眼有没有被取消。
        不看的话，"取消"在替身身上永远是立刻生效的——于是"取消之后上游真的停了"
        这件事验不到（真实 provider 那边是 fetch 收到 abort，替身这边只有这一处）。
      */
      throwIfAborted(opts.signal)
      yield chunks[i]

      const sent = i + 1
      if (this.script.truncateAfter === sent) throw truncatedError('length')
      if (this.script.errorAfter === sent) throw this.scriptError()
      if (this.script.stallAfter === sent) {
        // 挂住不动：时间长到任何"卡住"超时都会先触发
        await sleep(this.script.stallHoldMs ?? 600_000, opts.signal)
      }
    }

    if (this.script.errorAfter === 0) throw this.scriptError()
  }

  private scriptError(): LlmError {
    const code = this.script.errorCode ?? 'LLM_NETWORK'
    const message =
      code === 'LLM_AUTH'
        ? 'API key 被拒绝（401/403）。检查设置页里的 key 是否正确。'
        : code === 'LLM_RATE_LIMIT'
          ? 'LLM 供应商限流了（每分钟用量超了），稍等一下再试。'
          : code === 'LLM_QUOTA'
            ? '账号余额或额度用完了，请到供应商后台查看。'
            : '连不上供应商，检查接口地址和网络。'
    return new LlmError(code, message)
  }
}

/** 取消：抛和 fetch 一样的 `AbortError`，上层那条"原样抛"才有东西可认 */
function abortError(): Error {
  return new DOMException('This operation was aborted', 'AbortError')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(abortError())
      },
      { once: true },
    )
  })
}

/**
 * 按字数切片。默认 12 个字一片，接近真实模型的粒度
 * （一片几个 token），而且足够多片，界面"越写越长"才看得出来。
 */
export function chunkText(text: string, size = 12): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

/**
 * 替身的"讲解"长什么样。
 *
 * ⚠️ **它不是 M4 的骨架**，只是一段**结构上像讲解**的文本：有标题行、有空行分段、
 * 有中英混排、长度接近真货。M3 要验的是管道（分片、取消、缓存、界面层次），
 * 内容和风格是 M4 的事（§7.1），所以这里一个字都不值得较真——
 * 但"有分段、有标题行"是必须的：M3-4 的截图要看得出整篇的层次。
 */
export function fakeExplainText(term: string, kind: string): string {
  if (kind === 'sentence') {
    return [
      `**原句**：${term}`,
      '',
      '**整句意思**：这一句的中文意思写在这里（离线替身）。说话人的语气、言外之意，以及它为什么这么说，都放这一段。',
      '',
      '**逐段拆解**',
      '- 前半句：主干在这里，中文说明（离线替身）。',
      '- 后半句：补充成分，中文说明（离线替身）。',
      '',
      '**在这个视频里**：这句话出现的位置和上下文说明（离线替身）。',
    ].join('\n')
  }

  return [
    /*
      ⚠️ 只有词条 + 词性，**不带音标**（v2.1-M4-3 删掉了原来的 `/ˈfeɪk/`，Xixi 2026-11-23 要求）。
      M4-2 的骨架禁止讲解重复主词条音标（`IPA_RULE`），替身还带着的话，
      每张截图上都和词典那一行并排出现"两个音标"——正是 §7.1 那条 ⚠️⚠️ 要消灭的样子，
      看图的人分不出是替身的问题还是骨架没生效。
    */
    `**${term}** n.`,
    '',
    `**核心意思**：${term} 的核心意思写在这里（离线替身）。一句话讲清它到底在说什么。`,
    '',
    '**按场景分**',
    `1. 日常口语里：${term} 的第一种用法（离线替身）。例：This is a fake example for ${term}.`,
    `2. 书面 / 正式场合：${term} 的第二种用法（离线替身）。`,
    '',
    '**容易混的词**：和它长得像但意思不同的那几个（离线替身）。',
    '',
    `**在这个视频里**：${term} 在这段话里的意思（离线替身）。`,
  ].join('\n')
}

/**
 * 「关于我」回显（v2.1-M4-4，**只在替身里**，Xixi 2026-11-13 同意）。
 *
 * e2e 看不到发出去的请求本身，只看得到讲解。不回显的话，"设置里存的那段真的进了
 * 请求"这件事 e2e 证明不了——单测只能证明 `buildExplainUser` 会拼、
 * `explain-service` 会读，证明不了 IPC → settings 表 → deps 这条线是通的。
 *
 * 回显**内容的前 12 个字**，不只是"收到了"：只回显标记的话，"读到的是空串 / 别的键"
 * 和"读对了"在 e2e 里长得一样。
 *
 * ⚠️ 判据是**标记在不在**，不是"内容空不空"：`buildExplainUser` 的"为空整段不出现"
 * 被拆掉时，请求里会多一个空的【关于我】——只看内容的话回显还是空的，
 * e2e 的阳性对照（没填 → 没有回显）就抓不到它。
 */
export const ABOUT_ME_ECHO_PREFIX = '（替身收到了「关于我」：'

/**
 * 【视频】【前后】回显（v2.1-M4-5，同上，只在替身里）。
 *
 * 前后句回显的是**条数**（"前 2 句、后 2 句"）+ 第一句前后句的开头：
 * 只回显"收到了"的话，开头 / 结尾那句取几句、差一位（off-by-one）都看不出来。
 * 判据同样是**标记在不在**。
 */
export const VIDEO_ECHO_PREFIX = '（替身收到了【视频】：'
export const NEIGHBORS_ECHO_PREFIX = '（替身收到了【前后】：'

/**
 * 【我最近收藏的词】回显（v2.1-M4-6，只在替身里）：**条数 + 第一个词**。
 * 只回显"收到了"的话，顺序反了（第一个不是最新的）、当前词没被排除（多一条）都看不出来。
 */
export const RECENT_VOCAB_ECHO_PREFIX = '（替身收到了【我最近收藏的词】：'

function recentVocabEcho(user: string): string {
  if (!user.includes(RECENT_VOCAB_MARKER)) return ''
  const terms = extractMarker(user, RECENT_VOCAB_MARKER)
    .split(', ')
    .filter(Boolean)
  return `\n\n${RECENT_VOCAB_ECHO_PREFIX}${terms.length} 个，第一个是 ${terms[0] ?? ''}）`
}

function videoEcho(user: string): string {
  let out = ''
  if (user.includes(VIDEO_MARKER)) {
    const head = Array.from(extractMarker(user, VIDEO_MARKER)).slice(0, 12).join('')
    out += `\n\n${VIDEO_ECHO_PREFIX}${head}…）`
  }
  if (user.includes(NEIGHBORS_MARKER)) {
    const lines = user.split('\n')
    const before = lines.filter((l) => l.startsWith('（前）')).length
    const after = lines.filter((l) => l.startsWith('（后）')).length
    out += `\n\n${NEIGHBORS_ECHO_PREFIX}前 ${before} 句、后 ${after} 句）`
  }
  return out
}

function aboutMeEcho(user: string): string {
  if (!user.includes(ABOUT_ME_MARKER)) return ''
  const head = Array.from(extractMarker(user, ABOUT_ME_MARKER)).slice(0, 12).join('')
  return `\n\n${ABOUT_ME_ECHO_PREFIX}${head}…）`
}

/**
 * 确定性的"补标点"：丢掉非语音标记，每 8 个词收一句，首字母大写。
 *
 * 它当然不懂英语——但它**严格遵守我们对真实模型的那条硬性要求**：
 * 一个词都不改、不增、不删（噪声除外）。E2E 要验的正是这条链路
 * （补标点 → 贴回带时间的词 → 按标点断句），不是断句断得漂不漂亮。
 */
const WORDS_PER_FAKE_SENTENCE = 8

export function fakePunctuate(text: string): string {
  const words = text
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !/^[[(][^\])]*[\])]$/.test(w))

  const lines: string[] = []
  for (let i = 0; i < words.length; i += WORDS_PER_FAKE_SENTENCE) {
    const group = [...words.slice(i, i + WORDS_PER_FAKE_SENTENCE)]
    group[0] = group[0].charAt(0).toUpperCase() + group[0].slice(1)
    lines.push(`${group.join(' ')}.`)
  }
  return lines.join('\n')
}

function wordPayload(term: string) {
  return {
    senses: [
      {
        zh: `${term} 的第一条释义（离线替身）`,
        example: `This is a fake example for ${term}.`,
        exampleZh: `这是 ${term} 的替身例句。`,
      },
      {
        zh: `${term} 的第二条释义（离线替身）`,
        example: `Another fake sentence about ${term}.`,
        exampleZh: `另一个关于 ${term} 的替身例句。`,
      },
    ],
    expressions: [
      { text: `${term} up`, register: '日常口语', zh: `${term} up 的中文解释` },
      { text: `pursuant to ${term}`, register: '法律', zh: `法律场合下的 ${term}` },
      // 白名单外的标签，验证归一到「通用」这条规则在真实链路上也生效
      { text: `${term} protocol`, register: 'medical-jargon', zh: `场合标签超纲的一条` },
    ],
  }
}

function sentencePayload(term: string) {
  // 取原句里真实存在的片段当要点，和真实模型的约定一致（text 必须逐字出现）
  const words = term.split(/\s+/).filter(Boolean)
  const frag = (from: number, len: number) => words.slice(from, from + len).join(' ') || term

  return {
    translation: `「${term}」的自然中文翻译（离线替身）`,
    analysis: `这句话在讲什么的整句解析（离线替身）。说话人想表达的意思、语气和言外之意都写在这里，不是逐词翻译。`,
    points: [
      { text: frag(0, 2), kind: '搭配', zh: `${frag(0, 2)} 的中文说明（离线替身）` },
      { text: frag(2, 2), kind: '语法', zh: `${frag(2, 2)} 的语法点说明（离线替身）` },
      // 类别超纲的一条，验证归一到「表达」这条规则在真实链路上也生效
      { text: frag(4, 2), kind: 'idiomatic-usage', zh: `类别标签超纲的一条` },
    ],
  }
}

function extractMarker(user: string, marker: string): string {
  const line = user.split('\n').find((l) => l.startsWith(marker))
  return line ? line.slice(marker.length).trim() : ''
}
