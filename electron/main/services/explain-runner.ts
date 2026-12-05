import type { AiExplainInput, AiExplainPush, AiExplainStartResponse, AppError } from '@shared/types'
import type { ExplainDeps } from './explain-service'
import { startExplain } from './explain-service'
import { LlmError } from './llm/types'

/**
 * 流式解词的"调度台"（v2.1-M3-3，TDD §6.3）。
 *
 * 它是 `explain-service`（一条流）和 IPC（很多条推送）之间的那一层，
 * **刻意不 import electron**：推送往哪儿去由 `sink` 注入，于是
 * "谁该收到哪一片"全部可以在单测里验，不用起窗口。
 *
 * ## 它只管四条规矩，而四条错了都不报错
 *
 * | 规矩 | 错了会怎样 |
 * |---|---|
 * | 新的 `start` 把之前在飞的掐掉 | 用户连点两个词，前一条继续烧 token，而且两股分片一起往界面上贴 |
 * | 只有**当前** requestId 的分片才发出去 | 后到的分片贴进了前一张卡片（§6.3 开头那句） |
 * | 一个 requestId **只发一个**终结事件 | 界面的状态机被推两次，"已取消"又被改回"失败" |
 * | 取消报 `cancelled`、**不是** `error` | 用户点一下取消，界面给他报"连不上供应商"（§6.2） |
 *
 * ## 为什么 requestId 由渲染进程生成
 *
 * 主进程生成的话，id 只能靠 `start` 的返回值带回渲染进程，而
 * `webContents.send` **可能早于 invoke 的 promise resolve** 到达——
 * 第一片到了而卡片还不知道自己的 id，那片只能丢。
 * 渲染进程自己生成（`crypto.randomUUID()`）就没有这个竞态。
 * 代价是要防重复 id，下面 `start` 第一行就是那个判断。
 */

export type ExplainPushSink = (push: AiExplainPush) => void

export interface ExplainRunner {
  start(requestId: string, input: AiExplainInput): AiExplainStartResponse
  cancel(requestId: string): void
  /**
   * 掐掉所有在飞的请求。
   *
   * ⚠️ 窗口关闭 / 页面重新加载 / 渲染进程崩溃都要调它（2026-11-06 Xixi 定）。
   * 只在 `send` 之前查 `isDestroyed` 是不够的：那只是"不再往一个没了的窗口发消息"，
   * **上游的请求还在跑、模型还在生成、钱还在花**，而且界面已经没了，
   * 没有任何人会看到结果，也没有任何人能点取消。
   */
  abortAll(): void
  /** 现在有几条在飞。给用例和自检用 */
  inFlight(): number
}

interface Entry {
  ac: AbortController
  /** 终结过了。**一个 requestId 只许终结一次** */
  settled: boolean
}

export function createExplainRunner(
  getDeps: () => ExplainDeps | null,
  sink: ExplainPushSink,
): ExplainRunner {
  const live = new Map<string, Entry>()

  /**
   * 往外发一片。
   *
   * 两个条件都要查：`settled` 挡的是"终结之后又来一片"，
   * `live.get() !== entry` 挡的是"这个 id 已经被新的 start 顶掉了"。
   * ⚠️ 不能指望上游收到 abort 就立刻停——真实 fetch 大多会停，
   * 但"停"这件事发生在网络那一侧，中间那一片可能已经在路上了。
   */
  const emit = (requestId: string, entry: Entry, push: AiExplainPush): void => {
    if (entry.settled || live.get(requestId) !== entry) return
    sink(push)
  }

  /** 终结：只有第一次算。之后这个 id 既不再发分片也不再发终结事件 */
  const settle = (requestId: string, entry: Entry, push: AiExplainPush | null): void => {
    if (entry.settled) return
    entry.settled = true
    if (live.get(requestId) === entry) live.delete(requestId)
    if (push) sink(push)
  }

  const abortOthers = (keep: string | null): void => {
    for (const [id, entry] of [...live]) {
      if (id === keep) continue
      /*
        ⚠️ 顶掉旧的**不发终结事件**。

        界面上那张卡片已经被新的一次解词替换掉了，给它推一个 `cancelled`
        只会让状态机多走一步"已取消"——而用户并没有取消任何东西。
        要紧的是 `ac.abort()`：上游真的停下来，token 不再烧（§6.3）。
      */
      settle(id, entry, null)
      entry.ac.abort()
    }
  }

  async function pump(
    requestId: string,
    entry: Entry,
    stream: AsyncIterable<string>,
  ): Promise<void> {
    let text = ''
    try {
      for await (const chunk of stream) {
        text += chunk
        emit(requestId, entry, { type: 'chunk', requestId, text: chunk })
      }
      /*
        `done` 带**权威全文**（2026-11-06 定）。

        渲染进程自己也在累加分片，但只靠累加的话，漏发一片的表现是
        "讲解少了一段"——没有报错、没人看得出来。带上全文之后，
        "界面上的最终文本 === 库里存的文本"才断言得到。
      */
      emit(requestId, entry, { type: 'done', requestId, text })
      settle(requestId, entry, null)
    } catch (e) {
      // 取消不是失败（§6.2）。`cancel()` 已经发过 `cancelled` 了，
      // 这里走的是"上游自己抛了 AbortError"那一路，settle 会挡掉重复
      if (isAbort(e)) {
        settle(requestId, entry, { type: 'cancelled', requestId })
        return
      }
      settle(requestId, entry, { type: 'error', requestId, error: toAppError(e) })
    }
  }

  return {
    start(requestId, input) {
      // 同一个 id 重复 start：直接拒。不拒的话两条流会抢同一个 id，
      // 界面根本分不出哪一片属于哪一次
      if (live.has(requestId)) {
        return { ok: false, error: { code: 'UNKNOWN', message: '这次解词已经在进行中了。' } }
      }

      const deps = getDeps()
      if (!deps) {
        return { ok: false, error: { code: 'UNKNOWN', message: '数据库尚未初始化' } }
      }

      // 新的一次解词，把之前在飞的全掐掉（用户连点两个词）
      abortOthers(null)

      const ac = new AbortController()
      const entry: Entry = { ac, settled: false }

      try {
        const started = startExplain(deps, input, {
          signal: ac.signal,
          // 推理型模型先"想"（v2.1-M4-7）：界面把首片前的提示换成「模型还在思考」。
          // 走 emit：被顶掉 / 已经终结的那一次不再往界面推
          onThinking: () => emit(requestId, entry, { type: 'thinking', requestId }),
        })
        live.set(requestId, entry)
        // 不 await：这条流要边跑边推，invoke 必须立刻返回
        void pump(requestId, entry, started.stream)

        return {
          ok: true,
          requestId,
          source: started.source,
          key: started.key,
          kind: started.kind,
          term: started.term,
          model: started.model,
          promptVersion: started.promptVersion,
          folded: started.folded,
          origin: started.cached
            ? {
                videoId: started.cached.videoId,
                videoTitle: started.cached.videoTitle,
                context: started.cached.context,
                model: started.cached.model,
                createdAt: started.cached.createdAt,
              }
            : null,
        }
      } catch (e) {
        // 没配 key / 输入不合法：**结构化返回**，不抛。
        // 抛出去的话渲染进程收到的是一个 Error 字符串，错误码整个丢了
        return { ok: false, error: toAppError(e) }
      }
    },

    cancel(requestId) {
      const entry = live.get(requestId)
      // 不认识的 id（已经结束了 / 从没开始过）一律当 no-op。
      // 报错的话，"卡片关掉时顺手取消一次"这种正常操作会变成一个错误提示
      if (!entry) return

      /*
        ⚠️ **立刻终结，不等上游反应。**

        上游可能正卡着（供应商半天不发新字节），等它注意到 abort 才发
        `cancelled` 的话，界面上那个"正在生成"会一直转圈——而用户已经点了取消。
        abort 照样发出去，真正的停止在那一侧发生（§6.3：不是只在界面上丢分片）。
      */
      settle(requestId, entry, { type: 'cancelled', requestId })
      entry.ac.abort()
    },

    abortAll() {
      for (const [id, entry] of [...live]) {
        // 界面已经没了，推送没有意义（而且窗口销毁后 send 会抛）——
        // 要紧的是 abort：请求真的停、缓存不写（半截讲解不入库，§6.5）
        settle(id, entry, null)
        entry.ac.abort()
      }
    },

    inFlight: () => live.size,
  }
}

/** fetch / SDK / 替身取消时抛的都是这个（见 llm/stream.ts 的约定） */
function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError'
}

function toAppError(e: unknown): AppError {
  if (e instanceof LlmError) return e.toAppError()
  return { code: 'UNKNOWN', message: 'AI 解词失败。' }
}
