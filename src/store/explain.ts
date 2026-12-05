import { create } from 'zustand'
import type { AiExplainFolding, AiExplainInput, AiExplainOrigin, AiExplainPush, AppError } from '@shared/types'

/**
 * AI 讲解的渲染进程状态机（v2.1-M3-4，TDD §6.3 / §6.7）。
 *
 * ## 为什么和 lookup store 分开
 *
 * 词典那一半是**同步、离线、零成本**的，讲解这一半是**流式、要钱、会失败**的。
 * 合成一个 store 的表现是"讲解一报错，整张卡片变成错误框"——
 * §5.5 的那条硬要求（没配 key 时查词完整可用）就是这么被破坏的（§5.3e ⑤）。
 * 分成两个之后，**词典那一块根本不在讲解的状态机里**，想塌也塌不了。
 *
 * ## 五个状态
 *
 * | 状态 | 屏幕上 |
 * |---|---|
 * | `idle` | 讲解区整块不显示，只有「AI 解词」按钮 |
 * | `streaming` | 已生成的文字 + 活动指示 + 「取消」 |
 * | `done` | 整篇 + 「AI 生成」+ 收藏 / 重新解词 |
 * | `cancelled` | **保留已生成的部分** + 「已取消」+「重新生成」 |
 * | `error` | 保留已生成的部分 + 错误 + 重试（词典块一直都在） |
 *
 * ⚠️ `cancelled` / `error` 都**不清空 `text`**：用户已经读到的那半篇不该被抹掉
 * （而且它没入库，§6.5——界面是这半篇唯一还存在的地方）。
 */

export type ExplainStatus = 'idle' | 'streaming' | 'done' | 'cancelled' | 'error'

interface ExplainState {
  status: ExplainStatus
  /** 已经收到的讲解全文。`done` 时被权威全文覆盖（见 `applyPush`） */
  text: string
  /** 这一篇是库里来的还是现在生成的。`null` = 还不知道（start 的回话还没到） */
  source: 'cache' | 'model' | null
  /** 出自哪个模型（命中缓存时是**当初**那个）。`null` = start 的回话还没到 */
  model: string | null
  /**
   * 这一篇是哪一版提示词骨架生成的（v2.1-M3-5）。`null` = start 的回话还没到。
   *
   * 只有一个用处：收藏时原样写进快照（`SavedExplain.promptVersion`）。
   * ⚠️ 渲染进程**不许自己编一个默认值**（比如 `?? 1`）：编出来的版本号
   * 在 M4 加一那天就开始撒谎，而它只在日后排查时把人带偏，当场一点痕迹都没有。
   */
  promptVersion: number | null
  folded: AiExplainFolding | null
  origin: AiExplainOrigin | null
  error: AppError | null
  /** 当前这次解词的 id。**所有推送都要和它对一遍**，对不上的是上一次的残片 */
  requestId: string | null
  /** 最后一片是什么时候到的。「还在等供应商（已 Xs）」靠它算（§6.7） */
  lastChunkAt: number
  /**
   * 主进程说了"这是推理型模型、正在先想"（`thinking` 推送，v2.1-M4-7）。
   * 首片之前据此把提示换成中性的「模型还在思考（已 X 秒）」；每次 start / reset 清零。
   */
  thinking: boolean

  start(input: AiExplainInput): Promise<void>
  cancel(): void
  /** 关卡片 / 换了个词：掐掉在飞的请求并清空。⚠️ 退订也在这里 */
  reset(): void
}

/**
 * 推送的订阅句柄。
 *
 * ⚠️ **只订一次**：每次 start 都订一遍的话，第 N 次解词的每一片会被处理 N 遍。
 * （这个坑在 M3-3 的 e2e 里真的踩过——`collect()` 重复订阅，
 * 一次解词收到两个终结事件。`onAiExplain` 返回退订函数就是为了这个。）
 */
let off: (() => void) | null = null

function ensureSubscribed(): void {
  if (off) return
  off = window.api.onAiExplain((push) => applyPush(push))
}

/**
 * 处理一片推送。
 *
 * ⚠️ 第一道就是 requestId 比对：用户连点两个词时，前一次的分片**还在路上**
 * （主进程那边已经 abort，但中间那一片可能已经发出来了）。不比的表现是
 * 前一个词的讲解贴进了后一张卡片——不报错，只是内容对不上（§6.3 开头那句）。
 */
function applyPush(push: AiExplainPush): void {
  const s = useExplainStore.getState()
  if (!s.requestId || push.requestId !== s.requestId) return

  switch (push.type) {
    case 'chunk':
      useExplainStore.setState({
        status: 'streaming',
        text: s.text + push.text,
        lastChunkAt: Date.now(),
      })
      return
    case 'thinking':
      // 幂等：短重试时可能再推一次
      useExplainStore.setState({ thinking: true })
      return
    case 'done':
      /*
        ⚠️ **用权威全文覆盖自己拼的那份**，不是 `text + push.text`。

        只靠累加的话，漏发一片的表现是"讲解少了一段"：不报错、没人看得出来。
        覆盖之后，"界面上的最终文本 === 库里存的那段" 才是可断言的
        （e2e 里每条流式用例都钉着这一句，Xixi 2026-11-06 定）。
      */
      useExplainStore.setState({ status: 'done', text: push.text, lastChunkAt: Date.now() })
      return
    case 'cancelled':
      // 已生成的部分留在屏幕上（它没入库，这里是它唯一还存在的地方）
      useExplainStore.setState({ status: 'cancelled' })
      return
    case 'error':
      useExplainStore.setState({ status: 'error', error: push.error })
      return
  }
}

export const useExplainStore = create<ExplainState>((set, get) => ({
  status: 'idle',
  text: '',
  source: null,
  model: null,
  promptVersion: null,
  folded: null,
  origin: null,
  error: null,
  requestId: null,
  lastChunkAt: 0,
  thinking: false,

  async start(input) {
    /*
      ⚠️ id 由**渲染进程**生成（§6.3）。主进程生成的话，id 只能靠 invoke 的
      返回值带回来，而 `webContents.send` 可能**早于** promise resolve 到达——
      第一片到了而卡片还不知道自己的 id，那片只能丢。
    */
    const requestId = crypto.randomUUID()
    const now = Date.now()
    set({
      requestId,
      status: 'streaming',
      text: '',
      source: null,
      model: null,
      promptVersion: null,
      folded: null,
      origin: null,
      error: null,
      lastChunkAt: now,
      thinking: false,
    })
    ensureSubscribed()

    const res = await window.api.startAiExplain(requestId, input)

    // 等回话的工夫用户又点了别的词：这次的回话整个作废
    if (get().requestId !== requestId) return

    if (!res.ok) {
      set({ status: 'error', error: res.error })
      return
    }

    /*
      ⚠️⚠️ **这里只写元数据，一个字都不碰 `status` / `text`。**

      分片（甚至整个 `done`）完全可能在这句 await 回来**之前**就到了——
      命中缓存那条路是同步返回一整篇，几乎总是这样。
      顺手把 status 设回 `streaming` 的话，表现是：缓存命中的讲解在屏幕上
      永远转着圈，文字明明已经全在那儿了（而且不报错）。
    */
    set({
      source: res.source,
      model: res.model,
      promptVersion: res.promptVersion,
      folded: res.folded,
      origin: res.origin,
    })
  },

  cancel() {
    const { requestId, status } = get()
    if (!requestId || status !== 'streaming') return

    /*
      本地**立刻**进 `cancelled`，不等主进程回话：供应商可能正卡着，
      等它注意到 abort 才回的话，用户点完取消还要盯着转圈（§6.3）。

      ⚠️ 之后主进程那一个终结事件照样会被 `applyPush` 收下，而且**它说了算**：
      取消和 `done` 撞在同一瞬间时，主进程那边 `settle` 只认第一个——
      如果它已经发了 `done`，那篇讲解是真的生成完并且入了库的，
      这里就该被改回 `done`，而不是骗用户说"已取消"。
    */
    set({ status: 'cancelled' })
    void window.api.cancelAiExplain(requestId)
  },

  reset() {
    const { requestId, status } = get()
    // 卡片关了但请求还在飞 = 没人看得到结果、也没人能点取消，而钱照花（§6.3）
    if (requestId && status === 'streaming') void window.api.cancelAiExplain(requestId)
    off?.()
    off = null
    set({
      status: 'idle',
      text: '',
      source: null,
      model: null,
      promptVersion: null,
      folded: null,
      origin: null,
      error: null,
      requestId: null,
      lastChunkAt: 0,
      thinking: false,
    })
  },
}))
