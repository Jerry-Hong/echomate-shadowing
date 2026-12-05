import { describe, expect, it, vi } from 'vitest'
import {
  QUIT_FALLBACK_MS,
  runQuitSequence,
  runShutdown,
  type QuitSequenceDeps,
} from '../../electron/main/services/shutdown'

/**
 * 退出时序（v2-M3，2026-10-14 排查"Cmd+Q 关不掉"时加固）。
 *
 * 这一组钉的是**两条在 Electron 进程里复现不了的不变量**——
 * 要让它们在真机上发生，得让某个底层调用恰好抛（我在真实 dev、真实库、
 * DevTools 开着、真 Vite dev server 四种配置下都没能复现）。
 * 所以只能靠注入式单测：
 *
 *   · flush 不管 reject 还是同步抛，**退出都必须走完**；
 *   · 某一步收尾动作抛了，**后面几步照常跑，而且不许往外抛**
 *     （往外抛会被 before-quit 收到，整个退出就被取消了）。
 *
 * 两条实测的 Electron 行为写在 shutdown.ts 的文件头里。
 */

interface Harness {
  deps: QuitSequenceDeps
  calls: string[]
  /** 被 schedule 排下来的那个兜底回调（单测里手动触发） */
  fallback: { fn: () => void; ms: number } | null
  warnings: string[]
}

function harness(flush: () => Promise<void>): Harness {
  const h: Harness = {
    calls: [],
    fallback: null,
    warnings: [],
    deps: {
      flush: async () => {
        h.calls.push('flush')
        await flush()
      },
      markQuitting: () => h.calls.push('markQuitting'),
      quit: () => h.calls.push('quit'),
      exit: () => h.calls.push('exit'),
      schedule: (fn, ms) => {
        h.calls.push(`schedule(${ms})`)
        h.fallback = { fn, ms }
      },
      warn: (m) => h.warnings.push(m),
    },
  }
  return h
}

describe('runQuitSequence', () => {
  it('一切正常时：先标记可以关库，再退出', async () => {
    const h = harness(async () => {})
    await runQuitSequence(h.deps)

    /**
     * 顺序有两条约束：
     *   · `markQuitting` 在 `quit` 之前 —— 关库那个处理函数要靠它判断；
     *   · **`schedule` 也在 `quit` 之前** —— `quit()` 会同步触发 before-quit，
     *     那里抛异常时异常从 `quit()` 原地抛出来，排在后面的兜底就没了
     *     （正是"退出被取消"这唯一需要兜底的情形，见 shutdown.ts）。
     */
    expect(h.calls).toEqual(['flush', 'markQuitting', `schedule(${QUIT_FALLBACK_MS})`, 'quit'])
    expect(h.warnings).toEqual([])
  })

  /**
   * ⚠️ **本节最要紧的一条。**
   *
   * 原来的写法是 `flushStudy(...).then(() => { quitting = true; app.quit() })`
   * ——flush 一 reject，`.then()` 就不跑，`app.quit()` 永远不会被调用，
   * 应用**永久关不掉**（主线程还在正常跑事件循环，所以看起来一点问题都没有，
   * 只是按退出没反应）。
   */
  it('flush reject 了，照样退出', async () => {
    const h = harness(async () => {
      throw new Error('假装 webContents.send 抛了')
    })
    await runQuitSequence(h.deps)

    expect(h.calls).toContain('markQuitting')
    expect(h.calls).toContain('quit')
    // 丢了那一段要说出来，不静默
    expect(h.warnings.join()).toMatch(/写库失败/)
  })

  it('flush 同步抛（promise 都没建起来），照样退出', async () => {
    const h = harness(() => {
      throw new Error('同步抛')
    })
    await runQuitSequence(h.deps)

    expect(h.calls).toContain('markQuitting')
    expect(h.calls).toContain('quit')
  })

  it('flush 永远不 resolve 也不该让 runQuitSequence 自己卡住的部分出错', async () => {
    // 这里只验"卡住的是 await flush，而不是别的东西"：
    // 真实世界里 flushStudy 自己有 300ms 超时兜底
    const h = harness(() => new Promise<void>(() => {}))
    let settled = false
    void runQuitSequence(h.deps).then(() => {
      settled = true
    })
    await new Promise((r) => setTimeout(r, 20))

    expect(settled).toBe(false)
    expect(h.calls).toEqual(['flush'])
  })

  /**
   * 兜底那一道闸：`quit()` 成功的话进程已经没了，这个回调跑不到。
   * 真跑到了说明退出被谁取消了（shutdown.ts 文件头 ①），只能硬退。
   */
  describe('兜底的硬退', () => {
    it('排了一个 2 秒的定时器', async () => {
      const h = harness(async () => {})
      await runQuitSequence(h.deps)

      expect(h.fallback?.ms).toBe(QUIT_FALLBACK_MS)
      expect(QUIT_FALLBACK_MS).toBe(2_000)
    })

    it('quit() 自己抛了也不往外跑，兜底照样排上', async () => {
      const h = harness(async () => {})
      h.deps.quit = () => {
        h.calls.push('quit')
        throw new Error('before-quit 里有人抛了')
      }

      await expect(runQuitSequence(h.deps)).resolves.toBeUndefined()
      expect(h.fallback, 'quit() 抛了之后兜底没排上').not.toBeNull()

      h.fallback!.fn()
      expect(h.calls).toContain('exit')
    })

    it('到点还没退就 exit()，并且说明原因', async () => {
      const h = harness(async () => {})
      await runQuitSequence(h.deps)

      expect(h.calls).not.toContain('exit')
      h.fallback!.fn()

      expect(h.calls).toContain('exit')
      expect(h.warnings.join()).toMatch(/退出被取消/)
    })

    it('flush 失败那条路上同样排了兜底', async () => {
      const h = harness(async () => {
        throw new Error('nope')
      })
      await runQuitSequence(h.deps)

      expect(h.fallback).not.toBeNull()
      h.fallback!.fn()
      expect(h.calls).toContain('exit')
    })
  })
})

describe('runShutdown', () => {
  it('按顺序跑完每一步', () => {
    const done: string[] = []
    runShutdown([
      { name: 'a', run: () => done.push('a') },
      { name: 'b', run: () => done.push('b') },
    ])
    expect(done).toEqual(['a', 'b'])
  })

  /**
   * ⚠️ **本节最要紧的一条。**
   *
   * 这些动作跑在 `before-quit` 里，而那里抛一个异常会让**整个退出被取消**
   * （实测，见 shutdown.ts 文件头 ①）。于是"`db.close()` 偶然抛一次"的后果
   * 不是"数据库没关干净"，而是**应用再也关不掉**。
   */
  it('某一步抛了：不往外抛，后面几步照常跑', () => {
    const done: string[] = []
    const warnings: string[] = []

    expect(() =>
      runShutdown(
        [
          { name: '关闭数据库', run: () => { throw new Error('database is busy') } },
          { name: '关闭本地伺服', run: () => done.push('server') },
        ],
        (m) => warnings.push(m),
      ),
    ).not.toThrow()

    // 关库失败不该连带让本地伺服也留着
    expect(done).toEqual(['server'])
    // 失败要说出来，而且要说清是哪一步
    expect(warnings.join()).toMatch(/关闭数据库/)
  })

  it('每一步各自独立：第一步和最后一步都抛也不影响中间那步', () => {
    const done: string[] = []
    const warnings: string[] = []

    runShutdown(
      [
        { name: '一', run: () => { throw new Error('x') } },
        { name: '二', run: () => done.push('二') },
        { name: '三', run: () => { throw new Error('y') } },
      ],
      (m) => warnings.push(m),
    )

    expect(done).toEqual(['二'])
    expect(warnings).toHaveLength(2)
  })

  it('空列表什么都不做，也不抛', () => {
    expect(() => runShutdown([])).not.toThrow()
  })

  it('默认的 warn 走 console.warn，不会把异常吞得无声无息', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      runShutdown([{ name: '关闭数据库', run: () => { throw new Error('boom') } }])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0].join(' ')).toContain('关闭数据库')
    } finally {
      warn.mockRestore()
    }
  })
})
