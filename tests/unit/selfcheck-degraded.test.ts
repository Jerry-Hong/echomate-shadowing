import { describe, expect, it } from 'vitest'
import { selfCheckDegraded } from '../../src/components/SelfCheck'

/**
 * 自检条"出问题才现身"的判定（v2-M6 第 2 步，BACKLOG #49）。
 *
 * 打包版默认把自检条藏起来，但启动失败时它必须现身——那是唯一会说话的地方。
 * 这条判定决定了"现身"，所以它错了的后果分两种，都不响：
 *   · 判成失败太积极 → 打包版天天显示数据库完整路径，#49 等于没做
 *   · 判成失败太保守 → 启动失败时打包版一片空白，用户不知道发生了什么
 *
 * 放在单测而不是 e2e：dev 下 IPC 和 SQLite 都是好的，"坏掉"那一侧
 * **在 e2e 里根本造不出来**（库打不开的话主进程连窗口都不会创建）。
 * CSS 那一半由 `tests/e2e/skeleton.spec.ts` 盖属性验，旗标那一半由
 * `tests/packaged/packaging.spec.ts` 验，三层各管一段。
 */

const HEALTHY = { error: null, done: true, pong: 'pong', dbOk: true, dictOk: true }

describe('selfCheckDegraded', () => {
  it('一切正常 → 不现身', () => {
    expect(selfCheckDegraded(HEALTHY)).toBe(false)
  })

  it('探测 reject 了（error 有值）→ 现身', () => {
    expect(selfCheckDegraded({ ...HEALTHY, error: 'Error: 打不开' })).toBe(true)
  })

  it('IPC 不通 → 现身', () => {
    expect(selfCheckDegraded({ ...HEALTHY, pong: null })).toBe(true)
    expect(selfCheckDegraded({ ...HEALTHY, pong: '' })).toBe(true)
  })

  it('SQLite 没开起来 → 现身', () => {
    expect(selfCheckDegraded({ ...HEALTHY, dbOk: false })).toBe(true)
  })

  /**
   * 这一条是整组里最容易被"优化"掉的：没有它，判定在首帧就是 true，
   * 打包版每次启动都会把自检条连同数据库完整路径画出来再消失。
   * 闪一下很难在手测里抓到，所以这里正面钉住。
   */
  it('还没查完 → 先不算失败（否则打包版每次启动都会闪一下完整路径）', () => {
    expect(selfCheckDegraded({ error: null, done: false, pong: null, dbOk: false, dictOk: false })).toBe(
      false,
    )
  })

  it('还没查完，但已经 reject 了 → 照样现身（error 不等查完）', () => {
    expect(selfCheckDegraded({ error: '炸了', done: false, pong: null, dbOk: false, dictOk: false })).toBe(
      true,
    )
  })

  /**
   * ⚠️⚠️ **词典不在必须算错误态**（Xixi 2026-11-04 点名要的）。
   *
   * 打包版默认把自检栏整个藏起来，只有这个函数返回 true 时才现身。
   * 所以"自检栏里加一行词典状态"和"词典不在算错误态"是**同一件事的两半**，
   * 只做前一半的话，那行字在打包版里永远看不到 —— 而词典不在正是
   * 打包后最可能出问题的一环（走 extraResources + process.resourcesPath，
   * dev 和单测里那个全局量是 undefined，§2.4 / §5.1c）。
   */
  it('词典不在 → 现身', () => {
    expect(selfCheckDegraded({ ...HEALTHY, dictOk: false })).toBe(true)
  })

  /** 阳性对照：词典在的时候**不**现身，否则打包版会天天显示数据库完整路径（#49） */
  it('词典在 → 不现身', () => {
    expect(selfCheckDegraded({ ...HEALTHY, dictOk: true })).toBe(false)
  })

  /** 探测还没跑完时不现身：启动瞬间 dict 还是 null，不该闪一下 */
  it('探测还没跑完 → 不现身（哪怕词典那一项还没回来）', () => {
    expect(selfCheckDegraded({ ...HEALTHY, done: false, dictOk: false })).toBe(false)
  })
})
