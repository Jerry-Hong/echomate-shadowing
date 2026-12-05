import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearExplains,
  countExplains,
  getExplain,
  putExplain,
  type AiExplain,
} from '../../electron/main/services/ai-explain-store'
import { openDb, type Db } from '../../electron/main/services/db'

/**
 * `ai_explains` 的读写（v2.1-M3-2，TDD §6.4 / §6.5）。
 *
 * 用真 SQLite 而不是假 db：这一层的全部内容就是 `(key, kind)` 主键上的
 * UPSERT 和 `prompt_version` 比较，而这两件**只有真库才算验过**——
 * 假 db 里"覆盖原行"永远是对的，因为那是我自己写的那行 JS。
 */

const BASE: AiExplain = {
  key: 'go',
  kind: 'word',
  term: 'go',
  videoId: 'UF8uR6Z6KLc',
  videoTitle: '乔布斯斯坦福演讲',
  context: 'I went to see him.',
  provider: 'openai-compatible',
  model: 'gpt-4o',
  promptVersion: 1,
  text: '**go** 的讲解正文',
  createdAt: 1_700_000_000_000,
}

describe('ai_explains 读写', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('存进去再取出来，每一列都原样回来', () => {
    putExplain(db, BASE)
    expect(getExplain(db, 'go', 'word', 1)).toEqual(BASE)
  })

  it('没有这条就是 null，不抛', () => {
    expect(getExplain(db, 'nope', 'word', 1)).toBeNull()
  })

  it('视频和原句可空（搜索框那条路没有视频上下文）', () => {
    putExplain(db, { ...BASE, videoId: null, videoTitle: null, context: null })
    const hit = getExplain(db, 'go', 'word', 1)
    expect(hit?.videoId).toBeNull()
    expect(hit?.videoTitle).toBeNull()
    expect(hit?.context).toBeNull()
  })

  /**
   * ⚠️ 主键里有 kind（§6.4）。同一串字面被判成两种类型时是**两条**，
   * 各自存自己那套骨架的讲解——"Let it go" 和 "Let it go." 就是这么分开的。
   */
  it('同一个 key、不同 kind 是两条，互不覆盖', () => {
    putExplain(db, { ...BASE, key: 'let it go', kind: 'phrase', text: '词组讲解' })
    putExplain(db, { ...BASE, key: 'let it go', kind: 'sentence', text: '句子讲解' })

    expect(countExplains(db)).toBe(2)
    expect(getExplain(db, 'let it go', 'phrase', 1)?.text).toBe('词组讲解')
    expect(getExplain(db, 'let it go', 'sentence', 1)?.text).toBe('句子讲解')
  })

  /** 「重新解词」走的就是这条：库里**仍然一行**，内容是新的 */
  it('同一个 (key, kind) 再写一次是覆盖，不是插一条', () => {
    putExplain(db, BASE)
    putExplain(db, {
      ...BASE,
      term: 'go',
      videoId: 'another11',
      videoTitle: '另一个视频',
      context: 'He goes there.',
      model: 'gpt-4o-mini',
      text: '重新生成的讲解',
      createdAt: 1_800_000_000_000,
    })

    expect(countExplains(db)).toBe(1)
    const hit = getExplain(db, 'go', 'word', 1)
    expect(hit?.text).toBe('重新生成的讲解')
    expect(hit?.videoTitle).toBe('另一个视频')
    expect(hit?.model).toBe('gpt-4o-mini')
    expect(hit?.createdAt).toBe(1_800_000_000_000)
  })

  /**
   * 版本不一致按未命中处理（Xixi 2026-11-05 补的第 1 点）。
   *
   * 阳性对照在后半截：同一行、只把要求的版本改回去就命中了。
   * 没有对照的话，"永远返回 null"（比如 SQL 写错了表名）也是绿的。
   */
  it('prompt_version 不一致 → 当未命中；版本对上就命中', () => {
    putExplain(db, { ...BASE, promptVersion: 1 })

    expect(getExplain(db, 'go', 'word', 2)).toBeNull()
    expect(getExplain(db, 'go', 'word', 1)?.text).toBe(BASE.text)

    // 行还在：版本不一致只是不用它，不是删掉它
    expect(countExplains(db)).toBe(1)
  })

  it('清除全部：清掉几行说得出来，清完是 0', () => {
    putExplain(db, BASE)
    putExplain(db, { ...BASE, key: 'story', term: 'story' })
    // 阳性对照：清之前真的有东西（不然"清完是 0"在一开始就是 0 的情况下也绿）
    expect(countExplains(db)).toBe(2)

    expect(clearExplains(db)).toBe(2)
    expect(countExplains(db)).toBe(0)
    expect(getExplain(db, 'go', 'word', 1)).toBeNull()
  })
})

describe('ai_explains 表结构', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-explain-schema-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('kind 只接受约定的三种', () => {
    expect(() => putExplain(db, { ...BASE, kind: 'paragraph' as 'word' })).toThrow(/CHECK/)
  })

  it('列齐全（漏一列的表现是运行到那一行才炸）', () => {
    const cols = (db.pragma('table_info(ai_explains)') as Array<{ name: string }>).map((c) => c.name)
    expect(cols.sort()).toEqual(
      [
        'context',
        'created_at',
        'key',
        'kind',
        'model',
        'prompt_version',
        'provider',
        'term',
        'text',
        'video_id',
        'video_title',
      ].sort(),
    )
  })

  it('主键就是 (key, kind) 这两列，顺序也对', () => {
    const pk = (db.pragma('table_info(ai_explains)') as Array<{ name: string; pk: number }>)
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name)
    expect(pk).toEqual(['key', 'kind'])
  })
})
