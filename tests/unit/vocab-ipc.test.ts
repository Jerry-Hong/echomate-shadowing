import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { registerVocabIpc } from '../../electron/main/ipc/vocab'

/**
 * `vocab:count` / `vocab:cleanup` 的通道契约（v2.1-M5-3，TDD §8.2）。
 *
 * ## 本仓第一次在单测里 `vi.mock('electron')`
 *
 * 以前 IPC 一律只在 e2e 里验。这两条只碰库、不建 dictService，所以可以把 `ipcMain` 换成一个
 * 只收集处理函数的替身，注册之后直接调：通道名、返回形状、库没起来、非法 mode 都能在毫秒级验掉。
 *
 * ⚠️ 这里**验不到接线**：`index.ts` 有没有调用 `registerVocabIpc`、preload 有没有暴露，
 * 本文件都看不见（这里是自己调的 register）。那一段归 tests/e2e/vocab-cleanup.spec.ts。
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, Handler>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      if (handlers.has(channel)) throw new Error(`重复注册 ${channel}`)
      handlers.set(channel, fn)
    },
  },
}))

let dir: string
let db: Db | null

function invoke(channel: string, ...args: unknown[]): unknown {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`没有注册 ${channel}`)
  return fn({}, ...args)
}

function seed(n: number, interval = 1): void {
  const ins = db!.prepare(
    "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES (?, 'word', '{}', ?)",
  )
  const st = db!.prepare('INSERT INTO review_state (vocab_id, interval_days, due_at) VALUES (?, ?, 0)')
  db!.transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = Number(ins.run(`t${interval}-${i}`, i).lastInsertRowid)
      st.run(id, interval)
    }
  })()
}

function vocabCount(): number {
  return (db!.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n
}

beforeEach(() => {
  handlers.clear()
  dir = mkdtempSync(join(tmpdir(), 'shadow-vocab-ipc-'))
  db = openDb(join(dir, 'test.db'))
  registerVocabIpc(() => db)
})
afterEach(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('vocab IPC 契约', () => {
  it('恰好注册 vocab:count 和 vocab:cleanup 两条', () => {
    expect([...handlers.keys()].sort()).toEqual(['vocab:cleanup', 'vocab:count'])
  })

  it('vocab:count 返回 { total, shouldPrompt, wouldRemove }', () => {
    seed(990)
    seed(10, 61)
    expect(invoke('vocab:count')).toEqual({
      total: 1000,
      shouldPrompt: true,
      wouldRemove: { keepRecent: 700, mastered: 10, all: 1000 },
    })
  })

  it.each([
    ['keep-recent', 700, 300],
    ['mastered', 10, 990],
    ['all', 1000, 0],
  ] as const)('vocab:cleanup(%s) 返回 { ok, removed, total }', (mode, removed, total) => {
    seed(990)
    seed(10, 61)
    expect(invoke('vocab:cleanup', mode)).toEqual({ ok: true, removed, total })
    expect(vocabCount()).toBe(total)
  })

  it("vocab:cleanup('later') 一行不删，只写 vocab.cleanupNoticeAt", () => {
    seed(1000)
    expect(invoke('vocab:cleanup', 'later')).toEqual({ ok: true, removed: 0, total: 1000 })
    expect(vocabCount()).toBe(1000)
    const row = db!.prepare("SELECT value FROM settings WHERE key = 'vocab.cleanupNoticeAt'").get()
    expect(row).toEqual({ value: '1000' })
    expect(invoke('vocab:count')).toMatchObject({ total: 1000, shouldPrompt: false })
  })

  it.each(['', 'ALL', 'delete', 'keep_recent', null, undefined, 42, { mode: 'all' }])(
    '不认识的 mode %j：ok: false，一行不删、settings 不写',
    (mode) => {
      seed(1000)
      const res = invoke('vocab:cleanup', mode) as { ok: boolean; error?: { code: string } }
      expect(res.ok).toBe(false)
      expect(res.error?.code).toBe('UNKNOWN')
      expect(vocabCount()).toBe(1000)
      expect(db!.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 })
    },
  )

  it('库没起来：count 给零视图，cleanup 报错', () => {
    db!.close()
    db = null
    expect(invoke('vocab:count')).toEqual({
      total: 0,
      shouldPrompt: false,
      wouldRemove: { keepRecent: 0, mastered: 0, all: 0 },
    })
    expect(invoke('vocab:cleanup', 'all')).toMatchObject({ ok: false, error: { code: 'UNKNOWN' } })
  })
})
