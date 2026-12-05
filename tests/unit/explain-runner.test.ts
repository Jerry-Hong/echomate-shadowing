import type { LemmaResolver } from '@shared/explain-key'
import type { AiExplainPush } from '@shared/types'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { countExplains } from '../../electron/main/services/ai-explain-store'
import { openDb, type Db } from '../../electron/main/services/db'
import { createExplainRunner } from '../../electron/main/services/explain-runner'
import { FakeLlmProvider } from '../../electron/main/services/llm/fake'
import { LlmError, type LlmProvider, type LlmRequest } from '../../electron/main/services/llm/types'

/**
 * 流式解词的调度（v2.1-M3-3，TDD §6.3）。
 *
 * ## 这一组为什么必须在单测里
 *
 * 四条规矩的错法全都**不报错**：后到的分片贴进前一张卡片、前一条继续烧 token、
 * 终结事件推两次把"已取消"改回"失败"、取消被报成"连不上供应商"。
 * 而它们都发生在**时序**上——e2e 里只看得到最终那张卡片长什么样，
 * 看不到"第几片在什么时候发给了谁"。所以调度台 `sink` 注入，
 * 这里逐条对着推送序列验。
 *
 * （preload 有没有暴露、跨进程序列化之后形状还在不在，归 tests/e2e/explain.spec.ts。）
 */

const dict: LemmaResolver = {
  isHeadword: (form) => ['go'].includes(form.toLowerCase()),
  lemmas: (form) => (form.toLowerCase() === 'went' ? [{ word: 'go', kind: 'p' }] : []),
}

/**
 * 一个**不理 signal** 的 provider：收到 abort 之后照样把剩下的分片吐完。
 *
 * ⚠️ 这是故意的，而且是这一组里最要紧的一个装置。真实 fetch 在 abort 时
 * 会让读取立刻 reject，于是"调度台自己会不会丢掉过期分片"这件事
 * **被上游的礼貌行为掩盖掉了**——换个不那么礼貌的供应商（或者网络那一侧
 * 已经在路上的那一片）就露出来。这里让上游完全不配合，逼调度台自己把关。
 */
function rudeProvider(chunks: string[], hold: () => Promise<void>): LlmProvider {
  return {
    kind: 'openai-compatible',
    model: 'rude-fake',
    complete: async () => chunks.join(''),
    async *stream(_req: LlmRequest) {
      for (const c of chunks) {
        await hold()
        yield c
      }
    },
  }
}

/**
 * 一个能被手动放行的闸门：用来精确控制"第几片之后发生了什么"。
 *
 * ⚠️ 必须是**带许可计数的信号量**，不能只存一个 resolve 回调。
 * 第一版就是后者，结果 `let1()` 经常早于 generator 到达 `wait()`——
 * 那一下放行放在了空处，generator 随后开始等，永远等不到人放它走。
 * 表现是"第一片没出来"，看起来像调度台漏发了分片，其实是装置自己的时序问题
 * （§5.8 坑 (e)：破坏/失败先怀疑用例）。
 */
function gate() {
  let permits = 0
  const waiters: Array<() => void> = []
  return {
    /** provider 每片之前等这个 */
    wait: () =>
      new Promise<void>((resolve) => {
        if (permits > 0) {
          permits--
          resolve()
          return
        }
        waiters.push(resolve)
      }),
    /** 放行一片，并等到那一片真的走完 pump（含 sink）为止 */
    let1: async () => {
      const next = waiters.shift()
      if (next) next()
      else permits++
      // 一个宏任务足够把所有挂起的微任务跑完（generator yield → pump → sink）
      await new Promise((resolve) => setTimeout(resolve, 1))
    },
  }
}

describe('explain-runner 调度', () => {
  let dir: string
  let db: Db
  let pushes: AiExplainPush[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-runner-'))
    db = openDb(join(dir, 'test.db'))
    pushes = []
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function runner(provider?: LlmProvider, extra: { dbOk?: boolean } = {}) {
    const p = provider ?? new FakeLlmProvider('ok', { chunks: ['甲', '乙', '丙'] })
    const created: AbortSignal[] = []
    const spy: LlmProvider = {
      kind: p.kind,
      model: p.model,
      complete: (req) => p.complete(req),
      stream: (req, opts) => {
        if (opts?.signal) created.push(opts.signal)
        return p.stream(req, opts)
      },
    }
    const r = createExplainRunner(
      () =>
        extra.dbOk === false
          ? null
          : {
              db,
              createProvider: () => spy,
              dict,
              aboutMe: () => '',
              recentVocab: () => [],
              now: () => 1_700_000_000_000,
            },
      (push) => pushes.push(push),
    )
    return { r, signals: created }
  }

  const input = { term: 'went', kind: 'word' as const, videoTitle: '演讲' }

  /** 收到终结事件为止 */
  async function settled(timeoutMs = 2000): Promise<void> {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      if (pushes.some((p) => p.type !== 'chunk')) return
      await new Promise((r) => setTimeout(r, 2))
    }
    throw new Error(`等不到终结事件，收到的是：${JSON.stringify(pushes)}`)
  }

  /*
    v2.1-M4-7：推理型模型先"想"——provider 回调 onThinking → explain-service 原样传下去 → runner 推 `thinking`。
    这一条证 service + runner 这两段接线（provider 那段在 llm-reasoning-stall.test，IPC → 卡片那段在 e2e）。
    上面那条"一次正常的解词"是阳性对照：不是推理型模型时一个 `thinking` 都没有。
  */
  it('推理型模型：先推一个 thinking，再照常分片 + done', async () => {
    const { r } = runner(new FakeLlmProvider('ok', { chunks: ['甲', '乙'], thinkMs: 5 }))
    r.start('req-t', input)
    const until = Date.now() + 2000
    while (!pushes.some((p) => p.type === 'done') && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 2))
    }
    expect(pushes).toEqual([
      { type: 'thinking', requestId: 'req-t' },
      { type: 'chunk', requestId: 'req-t', text: '甲' },
      { type: 'chunk', requestId: 'req-t', text: '乙' },
      { type: 'done', requestId: 'req-t', text: '甲乙' },
    ])
  })

  it('推理型模型想满了：thinking 之后是 LLM_THINKING_TIMEOUT 的 error，而且只开了一次流（不自动重试）', async () => {
    const fake = new FakeLlmProvider('ok', { thinkTimeout: true })
    let opened = 0
    const counting: LlmProvider = {
      kind: fake.kind,
      model: fake.model,
      complete: (req) => fake.complete(req),
      stream: (req, opts) => {
        opened++
        return fake.stream(req, opts)
      },
    }
    const { r } = runner(counting)
    r.start('req-x', input)
    const until = Date.now() + 2000
    while (!pushes.some((p) => p.type === 'error') && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 2))
    }
    expect(pushes[0]).toEqual({ type: 'thinking', requestId: 'req-x' })
    expect(pushes[1]).toMatchObject({ type: 'error', requestId: 'req-x', error: { code: 'LLM_THINKING_TIMEOUT' } })
    expect(opened).toBe(1)
  })

  it('一次正常的解词：分片按序 + 一个 done，done 带权威全文', async () => {
    const { r } = runner()
    const res = r.start('req-1', input)

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.source).toBe('model')
    // 折叠了：发给模型的是原型，关系给界面渲染那一行
    expect(res.term).toBe('go')
    expect(res.folded).toEqual({ from: 'went', to: 'go', kind: 'p', kindLabel: '过去式' })

    await settled()

    expect(pushes).toEqual([
      { type: 'chunk', requestId: 'req-1', text: '甲' },
      { type: 'chunk', requestId: 'req-1', text: '乙' },
      { type: 'chunk', requestId: 'req-1', text: '丙' },
      { type: 'done', requestId: 'req-1', text: '甲乙丙' },
    ])
    expect(r.inFlight()).toBe(0)
  })

  it('命中缓存：source 是 cache，一片给完，带来源视频', async () => {
    const { r } = runner()
    r.start('req-1', input)
    await settled()
    pushes = []

    const { r: r2 } = runner()
    const res = r2.start('req-2', { ...input, videoTitle: '另一个' })
    expect(res.ok && res.source).toBe('cache')
    expect(res.ok && res.origin?.videoTitle).toBe('演讲')

    await settled()
    expect(pushes).toEqual([
      { type: 'chunk', requestId: 'req-2', text: '甲乙丙' },
      { type: 'done', requestId: 'req-2', text: '甲乙丙' },
    ])
  })

  /**
   * ⚠️ 用户连点两个词。两件事要同时成立：
   *   · 旧的那条**真的被 abort**（不然它继续烧 token，§6.3）；
   *   · 旧的那条**不再发任何推送**——哪怕上游不理 abort、还在吐分片。
   */
  it('新的 start 把旧的掐掉：旧 signal 被 abort，旧分片不再外发', async () => {
    const g = gate()
    const { r, signals } = runner(rudeProvider(['旧一', '旧二', '旧三'], g.wait))

    r.start('old', input)
    await g.let1() // 旧的吐了第一片
    expect(pushes).toEqual([{ type: 'chunk', requestId: 'old', text: '旧一' }])

    // 换一个词：新的 start
    const { r: _unused } = { r }
    void _unused
    r.start('new', { ...input, term: 'story' })
    expect(signals[0].aborted).toBe(true)

    // 旧的上游完全不理 abort，继续吐——这些片一个都不许出现
    await g.let1()
    await g.let1()
    expect(pushes.filter((p) => p.requestId === 'old')).toEqual([
      { type: 'chunk', requestId: 'old', text: '旧一' },
    ])
  })

  /** 顶掉旧的**不发终结事件**：用户没有取消任何东西，那张卡片已经被换掉了 */
  it('被顶掉的那条不会收到 cancelled / error', async () => {
    const g = gate()
    const { r } = runner(rudeProvider(['旧一', '旧二'], g.wait))
    r.start('old', input)
    await g.let1()
    r.start('new', { ...input, term: 'story' })
    await g.let1()

    expect(pushes.filter((p) => p.requestId === 'old' && p.type !== 'chunk')).toEqual([])
  })

  it('取消：立刻收到 cancelled、已发的分片还在、上游真的被 abort、不写缓存', async () => {
    const g = gate()
    const { r, signals } = runner(rudeProvider(['一', '二', '三'], g.wait))

    r.start('req-1', input)
    await g.let1()
    r.cancel('req-1')

    // ⚠️ 立刻终结，不等上游反应——上游可能正卡着，等它等于界面一直转圈
    expect(pushes).toEqual([
      { type: 'chunk', requestId: 'req-1', text: '一' },
      { type: 'cancelled', requestId: 'req-1' },
    ])
    expect(signals[0].aborted).toBe(true)

    // 上游不理 abort 继续吐，也不许再有任何推送
    await g.let1()
    await g.let1()
    expect(pushes).toHaveLength(2)
    expect(countExplains(db)).toBe(0)
    expect(r.inFlight()).toBe(0)
  })

  it('取消两次只终结一次；取消不认识的 id 是 no-op', async () => {
    const { r } = runner()
    r.start('req-1', input)
    r.cancel('req-1')
    r.cancel('req-1')
    r.cancel('从来没有过的 id')
    await new Promise((res) => setTimeout(res, 20))

    expect(pushes.filter((p) => p.type !== 'chunk')).toEqual([
      { type: 'cancelled', requestId: 'req-1' },
    ])
  })

  /**
   * ⚠️⚠️ 2026-11-06 Xixi 定的那条：窗口关闭 / 页面重载 / 渲染进程崩溃。
   *
   * 只在 send 之前查 isDestroyed 是不够的——那只做到"不往没了的窗口发消息"，
   * 请求还在跑、模型还在生成、钱还在花，而且没有任何人会看到结果、
   * 也没有任何人能点取消。
   */
  it('abortAll：上游被 abort、不再推送、不写缓存', async () => {
    const g = gate()
    const { r, signals } = runner(rudeProvider(['一', '二', '三'], g.wait))

    r.start('req-1', input)
    await g.let1()
    const before = pushes.length

    r.abortAll()

    expect(signals[0].aborted).toBe(true)
    expect(r.inFlight()).toBe(0)
    // 界面已经没了：连终结事件都不发（发了也没人收）
    expect(pushes).toHaveLength(before)

    await g.let1()
    await g.let1()
    expect(pushes).toHaveLength(before)
    // ⚠️ 最要紧的一条：半截讲解不入库（§6.5）
    expect(countExplains(db)).toBe(0)
  })

  it('abortAll 把**所有**在飞的都掐掉，而且可以重复调', async () => {
    const g = gate()
    const { r, signals } = runner(rudeProvider(['一', '二'], g.wait))

    // 刻意绕开"新 start 顶掉旧的"：直接看 abortAll 对多条的行为
    r.start('a', input)
    await g.let1()
    expect(r.inFlight()).toBe(1)

    r.abortAll()
    r.abortAll()
    expect(signals.every((s) => s.aborted)).toBe(true)
    expect(r.inFlight()).toBe(0)
  })

  it('出错：报 error 带错误码，不写缓存', async () => {
    const { r } = runner(
      new FakeLlmProvider('ok', { chunks: ['一', '二'], errorAfter: 1, errorCode: 'LLM_QUOTA' }),
    )
    r.start('req-1', input)
    await settled()

    const last = pushes.at(-1)
    expect(last?.type).toBe('error')
    expect(last?.type === 'error' && last.error.code).toBe('LLM_QUOTA')
    expect(countExplains(db)).toBe(0)
  })

  /**
   * ⚠️⚠️ **上游自己抛 AbortError（没有任何人点过取消）→ 也报 cancelled。**
   *
   * 这一条是破坏验证 ④ 逼出来的。原本只有下面那条"取消之后上游抛 AbortError"，
   * 而那条**走不到** `pump` 里的 isAbort 分支：`cancel()` 是同步终结的，
   * 上游随后抛什么都已经被 settle 挡掉了。于是把 isAbort 改成永远返回 false，
   * 1280 条用例**全绿**——那条分支压根没人验过。
   *
   * 它的现实触发源是**供应商自己 abort**：SDK 的内部超时、网关主动断流。
   * 那时候报「已取消」而不是「连不上供应商」是刻意的选择（§6.2）：
   * 用户手里还有已经生成的那一段，而「重新生成」就在旁边。
   */
  it('上游自己抛 AbortError（没人取消过）→ cancelled，不是 error', async () => {
    const selfAborting: LlmProvider = {
      kind: 'openai-compatible',
      model: 'rude-fake',
      complete: async () => '',
      async *stream() {
        yield '一'
        throw new DOMException('This operation was aborted', 'AbortError')
      },
    }
    const { r } = runner(selfAborting)
    r.start('req-1', input)
    await settled()

    expect(pushes.filter((p) => p.type !== 'chunk')).toEqual([
      { type: 'cancelled', requestId: 'req-1' },
    ])
    expect(countExplains(db)).toBe(0)
  })

  /** 取消不是失败（§6.2）。混成一个的表现是：点一下取消，界面报"连不上供应商" */
  it('取消之后上游抛 AbortError：终结事件仍然只有一个 cancelled', async () => {
    const { r } = runner(new FakeLlmProvider('ok', { chunks: ['一', '二', '三'], delayMs: 5 }))
    r.start('req-1', input)
    // 让第一片先出来，再从外面取消（走的是上游自己抛 AbortError 那条路）
    await new Promise((res) => setTimeout(res, 8))
    r.cancel('req-1')
    await new Promise((res) => setTimeout(res, 30))

    const terminals = pushes.filter((p) => p.type !== 'chunk')
    expect(terminals).toEqual([{ type: 'cancelled', requestId: 'req-1' }])
    expect(terminals.some((p) => p.type === 'error')).toBe(false)
  })

  it('同一个 requestId 重复 start：拒掉，不开第二条流', async () => {
    const g = gate()
    const { r, signals } = runner(rudeProvider(['一', '二'], g.wait))

    expect(r.start('same', input).ok).toBe(true)
    const again = r.start('same', input)
    expect(again.ok).toBe(false)
    expect(!again.ok && again.error.message).toMatch(/已经在进行中/)
    expect(signals).toHaveLength(1)
  })

  it('没配 key：结构化返回 NO_LLM_KEY，不抛、不留在飞记录', () => {
    const r = createExplainRunner(
      () => ({
        db,
        createProvider: () => {
          throw new LlmError('NO_LLM_KEY', '还没配好 LLM 供应商。')
        },
        dict,
        aboutMe: () => '',
        recentVocab: () => [],
      }),
      (push) => pushes.push(push),
    )

    const res = r.start('req-1', input)
    expect(res.ok).toBe(false)
    expect(!res.ok && res.error.code).toBe('NO_LLM_KEY')
    expect(r.inFlight()).toBe(0)
    expect(pushes).toEqual([])
  })

  it('库没起来：结构化返回，不抛', () => {
    const { r } = runner(undefined, { dbOk: false })
    const res = r.start('req-1', input)
    expect(res.ok).toBe(false)
    expect(!res.ok && res.error.message).toMatch(/数据库/)
  })

  it('输入不合法（空 / 太长）：结构化返回', () => {
    const { r } = runner()
    expect(r.start('a', { term: '   ', kind: 'word' }).ok).toBe(false)
    expect(r.start('b', { term: 'x'.repeat(401), kind: 'sentence' }).ok).toBe(false)
    expect(r.inFlight()).toBe(0)
  })
})
