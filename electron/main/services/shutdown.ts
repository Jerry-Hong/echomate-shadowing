/**
 * 退出时序（v2-M3，2026-10-14 排查 Cmd+Q 时加固）。
 *
 * **这个文件刻意不 import electron**：里面全是能在 node 里直接跑单测的纯逻辑。
 * "flush 抛了也照样退"、"关库抛了也照样退"这两条是退出路径最要紧的不变量，
 * 而它们在 Electron 进程里**复现不了**（得让某个底层调用恰好抛）——
 * 只有注入式单测钉得住。
 *
 * ## 两条实测出来的 Electron 行为（2026-10-14 用探针验的）
 *
 * ① **`before-quit` 处理函数里抛任何异常 → 整个退出被取消。**
 *    应用继续活着、主线程空闲、再按退出也没反应，而且界面上一点提示都没有。
 *
 * ② **`e.preventDefault()` 之后靠 promise 放行时，promise 一旦 reject，
 *    `.then()` 就不会跑 → `app.quit()` 永远不会被调用 → 永久卡住。**
 *
 * 两条合起来就是"应用关不掉，只能强退"。所以下面两个函数的唯一职责是：
 * **无论中间出什么事，退出都必须走完。**
 */

/**
 * 放行之后再等多久，还没退就硬退。
 *
 * 2 秒：正常路径上 `quit()` 一调用进程就没了，这个定时器根本不会跑到。
 * 它是给上面那条"退出被取消"留的最后一道闸——
 * 宁可少写最后几秒的学习时间，也不能让用户面对一个关不掉的应用。
 */
export const QUIT_FALLBACK_MS = 2_000

export interface QuitSequenceDeps {
  /** 让渲染层把最后一段写出去。**允许它抛，也允许它 reject** */
  flush(): Promise<void>
  /** 标记"可以关库了"。必须在 quit() 之前调（关库那个处理函数要看它） */
  markQuitting(): void
  /** 真的退出（app.quit）。被取消了也不抛，所以不能只靠它 */
  quit(): void
  /** 硬退（app.exit）。最后一道闸 */
  exit(): void
  /** setTimeout 的注入点，单测里手动触发 */
  schedule(fn: () => void, ms: number): void
  warn(message: string, detail: unknown): void
}

/**
 * `before-quit` 被拦下来之后的那段时序。
 *
 * **`markQuitting()` + `quit()` 放在 `finally` 里**，不是 `.then()` 里：
 * flush 不管是 reject 还是同步抛，退出都照样走完（见文件头 ②）。
 * 这不是洁癖——`.then()` 那个写法实测会让应用永久关不掉。
 */
export async function runQuitSequence(deps: QuitSequenceDeps): Promise<void> {
  try {
    await deps.flush()
  } catch (e) {
    // 写不出去就算了：应用马上就没了，没有下一次重试的机会。
    // 但**绝不能**因此卡住退出——那是更严重的问题。
    deps.warn('[study] 退出前写库失败，这一段丢了', e)
  } finally {
    deps.markQuitting()

    /**
     * 兜底**必须排在 `quit()` 之前**。
     *
     * ⚠️ 2026-10-14 实测的坑：`app.quit()` 会**同步**触发 `before-quit`，
     * 而那里的监听抛异常时，异常可能从 `quit()` 原地抛出来。
     * 把 `schedule(...)` 写在 `quit()` 后面的话，恰恰在"退出被取消"
     * 这唯一需要兜底的情形下，兜底压根没被排上。
     *
     * 排在前面：`quit()` 成功的话进程已经没了，这个定时器不会跑到；
     * 真跑到了说明退出被取消，硬退。
     */
    deps.schedule(() => {
      deps.warn('[study] 退出被取消了，硬退', { after: QUIT_FALLBACK_MS })
      deps.exit()
    }, QUIT_FALLBACK_MS)

    // `quit()` 自己也可能抛（同上）。抛了就只剩兜底那条路，不能让它往外跑
    try {
      deps.quit()
    } catch (e) {
      deps.warn('[study] app.quit() 抛了，等兜底硬退', e)
    }
  }
}

export interface ShutdownStep {
  name: string
  run(): void
}

/**
 * 逐条执行收尾动作（关库、关本地伺服…），**每条各自 try/catch**。
 *
 * 为什么必须这样：这些动作跑在 `before-quit` 里，而那里抛一个异常
 * 会把整个退出取消掉（文件头 ①）。于是
 * "`db.close()` 偶然抛一次"的后果不是"数据库没关干净"，
 * 而是**应用再也关不掉**——代价完全不成比例。
 *
 * 一条失败也不影响后面几条：关库失败不该连带让本地伺服也留着。
 */
export function runShutdown(
  steps: readonly ShutdownStep[],
  warn: (message: string, detail: unknown) => void = (m, d) => console.warn(m, d),
): void {
  for (const step of steps) {
    try {
      step.run()
    } catch (e) {
      warn(`[shutdown] ${step.name} 失败（不影响退出）`, e)
    }
  }
}
