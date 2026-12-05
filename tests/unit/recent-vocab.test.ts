import {
  RECENT_VOCAB_COUNT,
  RECENT_VOCAB_MAX_CHARS,
  sanitizeRecentVocab,
} from '@shared/explain-context'
import type { LookupKind } from '@shared/types'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { RECENT_VOCAB_MARKER, RECENT_VOCAB_NOTE, buildExplainUser } from '../../electron/main/services/llm/prompt'
import { recentVocabTerms } from '../../electron/main/services/vocab'

/**
 * 最近收藏的词（v2.1-M4-6，TDD §7.3）。全部离线。
 * 接线（设置表 → deps → 请求）在 `tests/e2e/recent-vocab.spec.ts`。
 */

describe('recentVocabTerms：从生词本里取', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-recent-vocab-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 直接插行：只关心 term / kind / created_at，card_json 随便给一个合法的空壳 */
  function seed(term: string, kind: LookupKind, createdAt: number) {
    db.prepare(
      "INSERT INTO vocab_items (term, kind, context, card_json, created_at) VALUES (?, ?, NULL, '{}', ?)",
    ).run(term, kind, createdAt)
  }

  it('生词本是空的 → 空列表', () => {
    expect(recentVocabTerms(db)).toEqual([])
  })

  it('按收藏时间倒序：最新的在前', () => {
    seed('old', 'word', 1)
    seed('newest', 'word', 3)
    seed('middle', 'phrase', 2)
    expect(recentVocabTerms(db)).toEqual(['newest', 'middle', 'old'])
  })

  it('最多 20 条（种 25 条），留最新的那 20 条', () => {
    for (let i = 0; i < 25; i++) seed(`w${i}`, 'word', i)
    const got = recentVocabTerms(db)
    expect(got).toHaveLength(RECENT_VOCAB_COUNT)
    expect(got[0]).toBe('w24')
    expect(got.at(-1)).toBe('w5')
  })

  it('不取句子（Xixi 2026-11-24 定：一句几十个词，20 句就是上千 token）', () => {
    seed('credential', 'word', 1)
    seed('I never graduated from college.', 'sentence', 2)
    seed('look for', 'phrase', 3)
    expect(recentVocabTerms(db)).toEqual(['look for', 'credential'])
  })

  it('排除用户查的原样和折叠后的原型；比较不分大小写、空白、两端标点', () => {
    seed('Went', 'word', 1)
    seed('go ', 'word', 2)
    seed('goes', 'word', 3)
    seed('credential', 'word', 4)
    // 查的是 went（折叠到 go）：went 和 go 都不要，goes 留着（Xixi 同意只排这两个）
    expect(recentVocabTerms(db, ['went', 'go'])).toEqual(['credential', 'goes'])
  })

  it('同一个词收藏过两次只算一条（留最新那次的位置）', () => {
    seed('Seek', 'word', 1)
    seed('credential', 'word', 2)
    seed('seek', 'word', 3)
    expect(recentVocabTerms(db)).toEqual(['seek', 'credential'])
  })

  it('⚠️ 排除和去重吃掉几条之后，仍然凑满 20 条（不是先取 20 再筛）', () => {
    for (let i = 0; i < 30; i++) seed(`w${i}`, 'word', i)
    seed('dup', 'word', 100)
    seed('DUP', 'word', 101)
    seed('went', 'word', 102)
    const got = recentVocabTerms(db, ['went'])
    expect(got).toHaveLength(RECENT_VOCAB_COUNT)
    expect(got.slice(0, 2)).toEqual(['DUP', 'w29'])
  })
})

describe('sanitizeRecentVocab：拼进提示词之前再清一遍', () => {
  it('正常的原样通过（顺序不变）', () => {
    expect(sanitizeRecentVocab(['b', 'a'])).toEqual(['b', 'a'])
  })

  it('最多 20 条，保留前面（= 最新的）', () => {
    const got = sanitizeRecentVocab(Array.from({ length: 25 }, (_, i) => `w${i}`))
    expect(got).toHaveLength(RECENT_VOCAB_COUNT)
    expect(got[0]).toBe('w0')
  })

  it('空的、非字符串、**中间**含换行的整条丢掉；首尾空白（含末尾的 \\r\\n）去掉就好', () => {
    expect(sanitizeRecentVocab(['  a ', '', ' ', 3, null, 'b\nc', 'd\re', 'f\r\n'])).toEqual(['a', 'f'])
  })

  it('超过 40 个字符截断加「…」', () => {
    const [got] = sanitizeRecentVocab(['x'.repeat(RECENT_VOCAB_MAX_CHARS + 10)])
    expect(got).toBe(`${'x'.repeat(RECENT_VOCAB_MAX_CHARS)}…`)
  })

  it('形状不对 → 空', () => {
    for (const bad of [null, undefined, 'a, b', 42, {}]) expect(sanitizeRecentVocab(bad)).toEqual([])
  })
})

describe('buildExplainUser：【我最近收藏的词】', () => {
  const base = { term: 'go', kind: 'word' as const }

  it('有收藏词 → 一行逗号分隔 + 用法说明（M4-5 从 system 拿掉的那条跟着这一段回来）', () => {
    const user = buildExplainUser({ ...base, recentVocab: ['credential', 'look for'] })
    expect(user).toContain(`${RECENT_VOCAB_MARKER}credential, look for`)
    expect(user).toContain('你之前查过 X，正好可以对比')
    expect(user).toContain('不许硬凑')
  })

  /*
    v2.1-M4-7 terra 重跑：无关的 deadline / itinerary 被塞进了例句和搭配。Xixi 2026-11-28 定加一句"只能在那一处提"。
    这条钉住那句话真的跟着收藏词发出去（模型照没照做只能看重跑）。
  */
  it('用法说明里写明：只能在「你之前查过」那一处提，不要塞进例句和搭配', () => {
    const user = buildExplainUser({ ...base, recentVocab: ['credential'] })
    expect(user).toContain(RECENT_VOCAB_NOTE)
    expect(RECENT_VOCAB_NOTE).toContain('收藏词只能在「你之前查过」那一处提，不要塞进例句和搭配；不相关就整处不提')
  })

  it('⚠️ 空列表 / null / 不传 → 和以前逐字相同', () => {
    const without = buildExplainUser(base)
    for (const recentVocab of [[], null, undefined, ['  ', '\n']]) {
      expect(buildExplainUser({ ...base, recentVocab })).toBe(without)
    }
    expect(without).not.toContain(RECENT_VOCAB_MARKER)
  })

  it('放在【关于我】之前', () => {
    const user = buildExplainUser({ ...base, recentVocab: ['seek'], aboutMe: '做软件开发' })
    expect(user.indexOf(RECENT_VOCAB_MARKER)).toBeLessThan(user.indexOf('【关于我】'))
  })

  it('拼之前再清一遍：传进来 25 条，发出去 20 条', () => {
    const user = buildExplainUser({
      ...base,
      recentVocab: Array.from({ length: 25 }, (_, i) => `w${i}`),
    })
    const line = user.split('\n').find((l) => l.startsWith(RECENT_VOCAB_MARKER))!
    expect(line.slice(RECENT_VOCAB_MARKER.length).split(', ')).toHaveLength(RECENT_VOCAB_COUNT)
  })
})
