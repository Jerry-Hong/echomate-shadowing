import { explainKeyOf, type Folding, type LemmaResolver } from '@shared/explain-key'
import { EXPLAIN_MAX_TOKENS, EXPLAIN_REASONING_MAX_TOKENS } from '@shared/explain-max-tokens'
import { MAX_LOOKUP_CHARS } from '@shared/lookup'
import { PROMPT_VERSION } from '@shared/prompt-version'
import type { LookupKind } from '@shared/types'
import type { VocabSearchDict } from '@shared/vocab-search'
import { getExplain, putExplain, type AiExplain } from './ai-explain-store'
import type { Db } from './db'
import { buildExplainUser, explainSystem } from './llm/prompt'
import { streamWithRetry } from './llm/stream'
import { LlmError, type LlmProvider } from './llm/types'
import { syncVocabExplain } from './vocab'

/**
 * AI 解词的编排层（v2.1-M3-2，TDD §6.4 / §6.5）。
 *
 * 和 lookup-service 一样**刻意不 import electron**：IPC（M3-3）只负责把
 * 这一层的 `AsyncIterable` 转成 `:chunk` / `:done` / `:error` 推送。
 *
 * 这一层只管四件事，每一件错了都**不报错**，所以每一件都要有正面用例：
 *   · 该用哪个缓存键（折叠），
 *   · 这次要不要调模型（命中 / 版本 / 重新解词），
 *   · 什么时候**才**允许写缓存（只有正常跑完），
 *   · 这篇讲解是"刚生成的"还是"来自某个视频的旧讲解"。
 */

/**
 * 当前提示词骨架的版本。
 *
 * ⚠️ **改了 `llm/prompt.ts` 里 explain 那几段文案，就要把这个数加一。**
 * 查缓存时版本不一致按未命中处理、生成后覆盖（见 `getExplain`）。
 * 不加的表现是：M4 换上真骨架之后，用户看到的还是 M3 占位 prompt 生成的旧讲解,
 * 而且**不报错**——"换了新版讲解还是老样子"。
 *
 * ⚠️ **M4 内部只加一次。** M4-2 换骨架、M4-4~M4-6 往 user 消息里加
 * 「关于我」/ 上下文 / 收藏的词，每一步都会动提示词文本，但它们**同属一个
 * 没发布过的里程碑**：没有任何用户见过 M4-4 的中间状态，所以版本停在 2，
 * 只更新哈希闸的那个值。加到 5 的唯一效果是把用户刚生成的讲解反复作废。
 *
 * ⚠️ 真身在 `@shared/prompt-version`（v2.1-M4-2 搬过去的，理由见那个文件）：
 * e2e 和截图脚本也要同一个数，而它们原来各写了一个字面量 `1`。
 * 这里**只是转出来**，让"解词的版本号"仍然在这个文件里读得到。
 */
export { PROMPT_VERSION }

/*
  讲解的长度上限 `EXPLAIN_MAX_TOKENS`（4500）原来是这里的 `MAX_TOKENS`，
  v2.1-M4-7 搬到 `@shared/explain-max-tokens`：对比脚本要用同一个数真调，
  而 import 这个文件会把 db / vocab 整串拉进来。来历和"撞上限不靠重试治"那几条都在那个文件里。
*/

export interface ExplainInput {
  term: string
  kind: LookupKind
  videoId?: string | null
  videoTitle?: string | null
  /** 这个词出现在哪句话里。入库，M4 的「在这个视频里」要用 */
  context?: string | null
  /**
   * 原句前后各两句（v2.1-M4-5，§7.5）。**不入库、不进缓存键**：只影响这一次生成。
   * 渲染进程传来的，`buildExplainUser` 里会 `sanitizeNeighbors` 再清一遍。
   */
  neighbors?: { before: string[]; after: string[] } | null
  /** 「重新解词」：无视缓存，生成完覆盖原行 */
  refresh?: boolean
}

export interface ExplainStart {
  /**
   * 这一篇是**从库里来的**还是**现在生成的**。
   *
   * ⚠️ 在第一片之前就定下来，不是流结束后才知道：界面要据此决定
   * 显示"正在生成…"还是"这段讲解来自视频《XXX》"（§6.1 的状态）。
   */
  source: 'cache' | 'model'
  key: string
  kind: LookupKind
  /** 发给模型 / 入库的那个词（折叠了就是原型） */
  term: string
  /**
   * 这一篇出自哪个模型。命中缓存时是**当初生成它的那个**（`hit.model`），
   * 不是现在配的那个——界面要把它和「AI 生成」标在一起（见 AiExplainStartResponse）。
   */
  model: string
  /**
   * 哪一版提示词骨架（v2.1-M3-5）。界面收藏时原样写进快照。
   *
   * ⚠️ 命中缓存时给的是**那一行里存的版本**，不是现在的 `PROMPT_VERSION`——
   * 虽然 `getExplain` 已经保证了两者相等（版本不一致按未命中处理），
   * 但这里读 `hit` 而不是读常量，是为了让那条保证**不成立时也不撒谎**。
   */
  promptVersion: number
  /**
   * 折叠结果。界面靠它渲染「你查的是 went（go 的过去式）」那一行。
   *
   * ⚠️ 它是**按这次查的词形现算的**，不是缓存里存的：`went` 生成之后从
   * `goes` 进来命中同一条，这一行必须显示 `goes` 的关系（第三人称单数）。
   */
  folded: Folding | null
  /** 命中缓存时：那一篇是什么时候、在哪个视频里生成的 */
  cached: AiExplain | null
  /** 讲解的文本流。命中缓存时**一次给完**（不假装打字） */
  stream: AsyncIterable<string>
}

export interface ExplainOptions {
  /**
   * 用户取消（§6.3）。
   *
   * ⚠️ **必须真的传到上游**（fetch 的 signal / SDK 的 signal），不是只在界面上
   * 丢掉后面的分片——那样 token 照花。所以它一路传到 `provider.stream()`，
   * 中间不做任何"自己判断一下"的加工。
   *
   * 取消的后果由语言保证：异常从 for-await 里抛出去，`putExplain` 不执行
   * （见 {@link fromModel}）。已生成的那部分留在界面上，不入缓存（§6.5）。
   */
  signal?: AbortSignal
  /** 多久没有新分片算卡住。默认走 `STREAM_STALL_MS`，注入只为单测不用真等 */
  stallMs?: number
  /**
   * provider 判定这次是推理型模型、正在先"想"时回调（v2.1-M4-7）。原样交给 `provider.stream`，
   * runner 据此给界面推 `thinking`。命中缓存那条路不调模型，自然不会触发。
   */
  onThinking?: () => void
}

export interface ExplainDeps {
  db: Db
  /**
   * 延迟创建 provider（同 lookup-service 的 `LlmProviderFactory`）。
   *
   * ⚠️ 传工厂而不是实例，是为了**命中缓存时一次都不碰供应商**：
   * 先建 provider 再查库的话，没配 key 的人连自己已经生成过的讲解都打不开，
   * 报的还是 `NO_LLM_KEY`（v2.1-M2-3 真的踩过，见 lookup-service 的同款注释）。
   */
  createProvider: () => LlmProvider
  /** 折叠要问的词典。不给 = 不折叠（§6.4 规则 5 的已知性质） */
  dict?: LemmaResolver | null
  /**
   * 同步生词本时重算 `search_text` 要用的词典（v2.1-M3-5）。
   *
   * ⚠️ 和上面那个 `dict` 实际上是**同一个实例**（`DictService` 两个接口都满足），
   * 但声明成两个：折叠要的是"原型是谁"，这里要的是"中文释义是什么"，
   * 两件事将来可能分别换掉。不给的表现是重新解词之后那一行的
   * `search_text` 里**丢了中文释义**——"按中文搜不到了"，不报错（§6.8）。
   */
  searchDict?: VocabSearchDict | null
  /**
   * 「关于我」（v2.1-M4-4，§7.2）。**每次真调模型时现读一次**，不在启动时读好存着：
   * 用户在设置页改完、不重启就该生效。读到空串 = 不发（提示词里整段不出现）。
   *
   * ⚠️⚠️ **刻意是必填的。** 做成可选的话，"忘了接线"和"用户没填"在每一条用例里
   * 都长得一样——请求里没有【关于我】，不报错（同 `LlmProvider.stream` 必填的理由）。
   *
   * ⚠️ 命中缓存那条路**不读它**：「关于我」不进缓存键（Xixi 2026-11-13 定），
   * 改了之后旧讲解照常命中，想要新的点「重新解词」——设置页那句 `ABOUT_ME_CACHE_NOTE` 说的就是这个。
   */
  aboutMe: () => string
  /**
   * 最近收藏的词（v2.1-M4-6，§7.3）。参数是**要排除的词**（用户查的原样 + 折叠后的原型）。
   * 和 `aboutMe` 同一套规矩：**每次真调模型时现读**（刚收藏的词下一次就该出现）、
   * **刻意必填**（可选的话"忘了接线"和"生词本是空的"长得一样）、**不进缓存键**
   * （每收藏一个词列表就变，进键等于每次收藏都让所有缓存失效）、命中缓存那条路不读它。
   */
  recentVocab: (exclude: readonly string[]) => string[]
  now?: () => number
}

/**
 * 开一次解词。
 *
 * **同步**返回，所以 `source` 在第一片之前就是确定的。
 * 真正的网络请求发生在调用方开始迭代 `stream` 之后。
 *
 * @throws LlmError 没配 key / 输入不合法。⚠️ 只有**要调模型**时才可能抛——
 *   命中缓存那条路上一次都不碰 provider。
 */
export function startExplain(
  deps: ExplainDeps,
  input: ExplainInput,
  opts: ExplainOptions = {},
): ExplainStart {
  const now = deps.now ?? Date.now
  const raw = input.term.trim()

  if (!raw) throw new LlmError('UNKNOWN', '没有选中任何文本。')
  if (raw.length > MAX_LOOKUP_CHARS) {
    throw new LlmError(
      'UNKNOWN',
      `选中的内容太长了（${raw.length} 字），一次最多查 ${MAX_LOOKUP_CHARS} 字。`,
    )
  }

  const { key, term, folded } = explainKeyOf(raw, input.kind, deps.dict)

  /*
    命中就直接给，模型一次都不调（§6.4）。

    ⚠️ 判据是 `getExplain` 返回非空，而它内部**比过了 prompt_version**。
    "行存在就算命中"这种写法会让 M4 换骨架之后旧讲解一直命中——
    和 v2.1-M2-3 那个坑（`ai !== null` 才算命中）是同一类：判据写宽了不报错。
  */
  if (!input.refresh) {
    const hit = getExplain(deps.db, key, input.kind, PROMPT_VERSION)
    if (hit) {
      return {
        source: 'cache',
        key,
        kind: input.kind,
        term: hit.term,
        model: hit.model,
        promptVersion: hit.promptVersion,
        // 现算的，不是 hit 里存的（见 ExplainStart.folded）
        folded,
        cached: hit,
        stream: oneChunk(hit.text),
      }
    }
  }

  // 走到这儿才需要供应商。没配 key 的报错必须出现在这之后（见 createProvider 的说明）
  const provider = deps.createProvider()

  return {
    source: 'model',
    key,
    kind: input.kind,
    term,
    model: provider.model,
    promptVersion: PROMPT_VERSION,
    folded,
    cached: null,
    stream: fromModel(deps, provider, {
      key,
      term,
      // ⚠️ 用户查的那个词形（went），不是折叠后的原型——同步生词本要用它，
      // 理由见 vocab.ts 的 syncVocabExplain
      rawTerm: raw,
      kind: input.kind,
      input,
      now,
      opts,
    }),
  }
}

/** 缓存命中：一次给完。假装一片片打字只会让用户以为又花了一次钱 */
async function* oneChunk(text: string): AsyncIterable<string> {
  yield text
}

/**
 * 真调模型，顺利跑完才写缓存。
 *
 * ⚠️⚠️ **`putExplain` 刻意放在 for-await 循环之后。**
 *
 * 三种半途而废都会跳过它，而且是语言本身保证的，不靠我们记得去判断：
 *   · 用户取消 / 上游出错 → 异常从循环里抛出去，后面那行不执行；
 *   · 界面关掉卡片（提前 `break` / 丢弃生成器）→ 走的是 generator 的
 *     `return()`，同样不会继续执行循环后面的语句。
 *
 * 为什么要这么小心：半截讲解进了库，**命中之后不报错**，
 * 表现是"这个词的讲解永远是断的"（§6.5）。
 */
async function* fromModel(
  deps: ExplainDeps,
  provider: LlmProvider,
  ctx: {
    key: string
    term: string
    /** 用户查的那个词形（折叠前）。只用来找生词本里那一条，见 syncVocabExplain */
    rawTerm: string
    kind: LookupKind
    input: ExplainInput
    now: () => number
    opts: ExplainOptions
  },
): AsyncIterable<string> {
  const db = deps.db
  const streamOpts = {
    ...(ctx.opts.signal ? { signal: ctx.opts.signal } : {}),
    ...(ctx.opts.stallMs === undefined ? {} : { stallMs: ctx.opts.stallMs }),
    ...(ctx.opts.onThinking ? { onThinking: ctx.opts.onThinking } : {}),
  }
  const req = {
    system: explainSystem(ctx.kind),
    user: buildExplainUser({
      term: ctx.term,
      kind: ctx.kind,
      context: ctx.input.context,
      // v2.1-M4-5：标题本来就传进来了（入库用），现在也拼进提示词；前后句只拼不存
      videoTitle: ctx.input.videoTitle,
      neighbors: ctx.input.neighbors,
      // 排除用户查的原样（went）和折叠后的原型（go）——讲的就是它，再说"你之前查过它"是废话
      recentVocab: deps.recentVocab([ctx.rawTerm, ctx.term]),
      aboutMe: deps.aboutMe(),
    }),
    maxTokens: EXPLAIN_MAX_TOKENS,
    // 推理分支（provider 发 max_completion_tokens 时）的上限，推理 token 也算在里面（v2.1-M4-7）
    reasoningMaxTokens: EXPLAIN_REASONING_MAX_TOKENS,
    // 讲解是给人读的自由文本，不是 JSON（§6.2）
    format: 'text' as const,
    // #28：重试归我们自己管，不让 SDK 的次数和我们的相乘（§6.6）
    providerRetries: 0,
  }

  let text = ''
  /*
    短重试只在首片之前发生，见 stream.ts 里那段 ⚠️⚠️。

    `signal` 同时交给两层：
      · `provider.stream` —— 让取消真的到达 fetch / SDK（§6.3）；
      · `streamWithRetry` —— 取消之后**不许再开一条新流**重试。
        只给前者的话，用户点了取消反而会触发一次重试，白花一次钱。
  */
  for await (const chunk of streamWithRetry((_attempt) => provider.stream(req, streamOpts), {
    ...(ctx.opts.signal ? { signal: ctx.opts.signal } : {}),
  })) {
    text += chunk
    yield chunk
  }

  /*
    ⚠️⚠️ **取消之后一个字都不许写。**

    上面那段注释说"三种半途而废都会跳过 putExplain，是语言本身保证的"——
    那句话只在**上游真的抛了**的前提下成立，而那是上游的礼貌，不是我们的保证：
      · abort 正好落在最后一片之后 → 这条流**正常结束**，走到这儿；
      · 不理 signal 的 provider（真实供应商里也有这种网关）→ 照样走到这儿。
    两种情况下，一篇已经被用户取消、或者窗口都已经关掉的讲解会进缓存，
    而它命中之后**不报错**（§6.5）。

    2026-11-06：这个洞是 Xixi 要求"窗口销毁要 abort 在飞请求"时，
    用一个**故意不理 signal 的假 provider** 露出来的。
    `tests/unit/explain-runner.test.ts` 的取消 / abortAll 两条正面钉着它。
  */
  ctx.opts.signal?.throwIfAborted()

  /*
    一个字都没产出 = 失败，不是"空讲解"（§6.2 的第一条约定）。

    两个 provider 自己都会抛 `LLM_BAD_OUTPUT`，这里**再挡一道**，
    因为这一层的后果不一样：空文本一旦进了缓存就会一直命中，
    表现是"这个词的讲解永远是空白"，而且不报错、再点也没用。
    （离线替身的 `bad` 模式正是"一片都不发然后正常结束"，走的就是这条。）
  */
  if (!text.trim()) {
    throw new LlmError('LLM_BAD_OUTPUT', '模型没有产出任何内容，没有讲解可以保存。')
  }

  const createdAt = ctx.now()

  putExplain(db, {
    key: ctx.key,
    kind: ctx.kind,
    term: ctx.term,
    videoId: ctx.input.videoId ?? null,
    videoTitle: ctx.input.videoTitle ?? null,
    context: ctx.input.context?.trim() || null,
    provider: provider.kind,
    model: provider.model,
    promptVersion: PROMPT_VERSION,
    text,
    createdAt,
  })

  /*
    已经收藏过的词：生词本里那份快照跟着更新成这一篇（v2.1-M3-5，Xixi 2026-11-06 定）。

    「重新解词」是用户主动点的，意思就是"我要新的那一篇"。不同步的表现是
    用户读到了新讲解、复习时看到的还是旧的——两边不一致，而且没有任何提示。

    ⚠️ 三件事由 `syncVocabExplain` 保证，不在这儿重复判断：
      · 没收藏过的词**不插新行**；
      · `review_state` 一个字都不碰（补一篇讲解不许重置复习进度）；
      · 用 `rawTerm` 找，不是折叠后的原型（见那边的 ⚠️⚠️）。

    ⚠️ 位置和 `putExplain` 一样关键：在循环**之后**。半途而废的那三种情形
    （取消 / 出错 / 卡片关掉）都走不到这里，于是半截讲解既不入缓存、
    也不会盖掉生词本里原本完整的那一篇（§6.5）。

    同步失败不许影响这次解词：讲解已经生成完、已经入库、界面上也读到了，
    为了一次生词本写入失败而把整条流变成"报错"是把好事办坏。
  */
  try {
    syncVocabExplain(db, {
      term: ctx.rawTerm,
      explain: { text, model: provider.model, promptVersion: PROMPT_VERSION, createdAt },
      dict: deps.searchDict,
    })
  } catch (e) {
    console.warn('[explain] 同步生词本里的讲解失败：', e)
  }
}
