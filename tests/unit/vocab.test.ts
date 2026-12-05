import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LookupCard, SavedExplain } from '@shared/types'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  backfillSearchText,
  findVocabByTerm,
  listVocab,
  removeVocab,
  saveVocab,
  syncVocabExplain,
} from '../../electron/main/services/vocab'

const NOW = 1_700_000_000_000

function card(over: Partial<LookupCard> = {}): LookupCard {
  return {
    term: 'serendipity',
    kind: 'word',
    context: 'What a serendipity!',
    videoId: null,
    pronunciation: { ipa: '/ˌserənˈdipədē/', audioUrl: null, source: 'stub' },
    senses: [{ zh: '意外之喜', example: 'What a serendipity!', exampleZh: '真是意外之喜！' }],
    expressions: [{ text: 'by serendipity', register: '日常口语', zh: '机缘巧合地' }],
    sentence: null,
    ai: { provider: 'openai-compatible', model: 'stub-model' },
    createdAt: NOW,
    ...over,
    // ⚠️ Partial 里的 explain 可能是 undefined（显式传 `{ explain: undefined }`），
    // 而卡片上这个字段的约定是"null = 没有讲解"（见 LookupCard.explain）
    explain: over.explain ?? null,
  }
}

let dir: string
let db: Db

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-vocab-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('vocab 生词本', () => {
  it('收藏后能原样读回整张卡片', () => {
    const entry = saveVocab(db, card(), NOW)
    expect(entry.id).toBeGreaterThan(0)

    const got = findVocabByTerm(db, 'serendipity')
    expect(got).not.toBeNull()
    expect(got!.card.senses[0].example).toBe('What a serendipity!')
    expect(got!.card.expressions[0].register).toBe('日常口语')
    expect(got!.card.pronunciation.ipa).toBe('/ˌserənˈdipədē/')
  })

  it('查重忽略大小写和多余空白', () => {
    saveVocab(db, card({ term: 'Bank On' , kind: 'phrase' }), NOW)
    expect(findVocabByTerm(db, '  bank   on ')).not.toBeNull()
  })

  it('同一个词条再收藏是更新，不是插一条新的', () => {
    saveVocab(db, card(), NOW)
    saveVocab(db, card({ senses: [{ zh: '新释义', example: 'New.', exampleZh: '新。' }] }), NOW + 1000)

    expect(listVocab(db)).toHaveLength(1)
    expect(findVocabByTerm(db, 'serendipity')!.card.senses[0].zh).toBe('新释义')
  })

  /**
   * kind 是从选中文本推断出来的，不是用户的意图：同一段文字少框一个句号，
   * 就会从「句子」变成「词组」。按 kind 分桶的话，收藏过的卡片再查就找不到了
   * ——验收时漏掉的正是这个。所以查重只看文本。
   */
  it('同一段文字被判成另一种 kind 时，仍然算同一条（更新而不是新增）', () => {
    saveVocab(db, card({ term: 'I never graduated from college.', kind: 'sentence' }), NOW)
    saveVocab(db, card({ term: 'I never graduated from college', kind: 'phrase' }), NOW + 1000)

    expect(listVocab(db)).toHaveLength(1)
    // kind 跟着最后一次更新走
    expect(findVocabByTerm(db, 'I never graduated from college')!.kind).toBe('phrase')
  })

  it('不同的文本仍然是不同的条目', () => {
    saveVocab(db, card({ term: 'bank' }), NOW)
    saveVocab(db, card({ term: 'banks' }), NOW)
    expect(listVocab(db)).toHaveLength(2)
  })

  it('收藏即进入复习队列（SM-2 初始状态）', () => {
    const entry = saveVocab(db, card(), NOW)
    const row = db.prepare('SELECT * FROM review_state WHERE vocab_id = ?').get(entry.id) as
      | { easiness: number; due_at: number; repetitions: number }
      | undefined

    expect(row).toBeDefined()
    expect(row!.easiness).toBe(2.5)
    expect(row!.repetitions).toBe(0)
    expect(row!.due_at).toBe(NOW)
  })

  it('列表按收藏时间倒序', () => {
    saveVocab(db, card({ term: 'first' }), NOW)
    saveVocab(db, card({ term: 'second' }), NOW + 1000)
    expect(listVocab(db).map((e) => e.term)).toEqual(['second', 'first'])
  })

  it('删除时把复习状态一起带走（外键级联）', () => {
    const entry = saveVocab(db, card(), NOW)
    removeVocab(db, entry.id)

    expect(listVocab(db)).toHaveLength(0)
    expect(db.prepare('SELECT COUNT(*) n FROM review_state').get()).toEqual({ n: 0 })
  })

  it('videoId 没抓过这个视频时存 NULL，不会因为外键失败', () => {
    const entry = saveVocab(db, card({ videoId: 'never-fetched' }), NOW)
    const row = db.prepare('SELECT video_id FROM vocab_items WHERE id = ?').get(entry.id)
    expect(row).toEqual({ video_id: null })
  })

  it('抓过的视频会关联到 videos 表的主键', () => {
    db.prepare(
      'INSERT INTO videos (video_id, url, title, duration_ms, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('abc123', 'https://x', 'T', 1000, NOW)

    const entry = saveVocab(db, card({ videoId: 'abc123' }), NOW)
    const row = db.prepare('SELECT video_id FROM vocab_items WHERE id = ?').get(entry.id) as {
      video_id: number
    }
    expect(row.video_id).toBeGreaterThan(0)
  })
})

/** 假词典：只回答"这个词的中文释义是什么"（真身是 DictService.lookup） */
function fakeDict(table: Record<string, string[]>) {
  return {
    lookup: (term: string) => ({
      entries: (table[term.toLowerCase()] ?? []).map((translation) => ({ translation })),
    }),
  }
}

const explainOf = (text: string): SavedExplain => ({
  text,
  model: 'fake-model',
  promptVersion: 1,
  createdAt: NOW + 5000,
})

/**
 * 搜索用的 `search_text`（v2.1-M3-5 §6.8）。
 *
 * 这一列错了**全都不报错**：界面上只显示"没有匹配"，而用户会以为是
 * 自己记错了那个词。所以每一样内容都要有一条正面用例。
 */
describe('search_text（收藏时拼好存下来）', () => {
  const dict = fakeDict({ college: ['n. 大学, 学院'], serendipity: ['n. 机缘巧合'] })

  it('存进库的那一列里有词典中文释义', () => {
    const entry = saveVocab(db, card({ term: 'college', senses: [], expressions: [] }), NOW, dict)
    expect(entry.searchText).toContain('大学')

    const row = db.prepare('SELECT search_text FROM vocab_items WHERE id = ?').get(entry.id) as {
      search_text: string
    }
    expect(row.search_text).toContain('大学')
  })

  it('读回来的条目带着它（listVocab / findVocabByTerm 两条路都要带）', () => {
    saveVocab(db, card({ term: 'college' }), NOW, dict)
    expect(listVocab(db)[0].searchText).toContain('大学')
    expect(findVocabByTerm(db, 'college')!.searchText).toContain('大学')
  })

  it('讲解随收藏存下来时，讲解全文也在里面', () => {
    const entry = saveVocab(
      db,
      card({ term: 'college', explain: explainOf('泛指高等院校，日常口语里也指本科') }),
      NOW,
      dict,
    )
    expect(entry.searchText).toContain('高等院校')
  })

  /** 不传词典只少了中文释义这一样，词条和原句照样在——收藏不许因为词典失败 */
  it('没给词典时照样存，只是少了中文释义', () => {
    const entry = saveVocab(db, card({ term: 'college' }), NOW)
    expect(entry.searchText).toContain('college')
    expect(entry.searchText).not.toContain('大学')
  })

  it('同一个词条再收藏时，这一列跟着更新', () => {
    saveVocab(db, card({ term: 'college', context: '第一次的原句' }), NOW, dict)
    saveVocab(db, card({ term: 'college', context: '第二次的原句' }), NOW + 1000, dict)

    const got = findVocabByTerm(db, 'college')!
    expect(got.searchText).toContain('第二次的原句')
    expect(got.searchText).not.toContain('第一次的原句')
  })
})

/**
 * 重新解词 → 生词本里那份快照跟着更新（v2.1-M3-5，Xixi 2026-11-06 定）。
 *
 * "我主动重新解词，说明要新的"。这一组盯住的四件事，错了都不报错：
 * 不更新（复习时看到旧的）、重置复习进度、给没收藏过的词插新行、
 * 以及**拿折叠后的原型去找**（went 收藏过、却更新不到）。
 */
describe('syncVocabExplain', () => {
  const dict = fakeDict({ went: ['v. 去（go 的过去式）'], go: ['vi. 去, 走'] })

  it('已收藏的词：card_json 里那份讲解更新成新的', () => {
    saveVocab(db, card({ term: 'went', explain: explainOf('旧的那一篇') }), NOW, dict)

    expect(syncVocabExplain(db, { term: 'went', explain: explainOf('新的那一篇'), dict })).toBe(true)
    expect(findVocabByTerm(db, 'went')!.card.explain!.text).toBe('新的那一篇')
  })

  it('原来只有词典部分（explain 为 null）的那条也补得上', () => {
    saveVocab(db, card({ term: 'went', explain: null }), NOW, dict)
    syncVocabExplain(db, { term: 'went', explain: explainOf('第一次补上的讲解'), dict })
    expect(findVocabByTerm(db, 'went')!.card.explain!.text).toBe('第一次补上的讲解')
  })

  /**
   * ⚠️⚠️ **复习进度一个字都不许动。**
   *
   * 补一篇讲解把攒了三个月的间隔清回第一天，这件事不报错，而且要等到
   * 下一次复习才看得出来——那时谁都不会想到是解词干的。
   */
  it('review_state 一个字都不动', () => {
    const entry = saveVocab(db, card({ term: 'went' }), NOW, dict)
    // 装作复习过几轮：间隔 15 天、第 3 次、下次到期在很久以后
    db.prepare(
      'UPDATE review_state SET easiness = 2.8, interval_days = 15, repetitions = 3, due_at = ?, last_reviewed_at = ? WHERE vocab_id = ?',
    ).run(NOW + 15 * 86_400_000, NOW, entry.id)
    const before = db.prepare('SELECT * FROM review_state WHERE vocab_id = ?').get(entry.id)

    syncVocabExplain(db, { term: 'went', explain: explainOf('新讲解'), dict })

    expect(db.prepare('SELECT * FROM review_state WHERE vocab_id = ?').get(entry.id)).toEqual(before)
  })

  it('收藏时间、kind、原句、视频都不动（只换讲解）', () => {
    const entry = saveVocab(db, card({ term: 'went', kind: 'word', context: '当时那句' }), NOW, dict)
    syncVocabExplain(db, { term: 'went', explain: explainOf('新讲解'), dict })

    const got = findVocabByTerm(db, 'went')!
    expect(got.id).toBe(entry.id)
    expect(got.createdAt).toBe(NOW)
    expect(got.kind).toBe('word')
    expect(got.card.context).toBe('当时那句')
  })

  /** 没收藏过的词解一次 → 生词本里不许凭空多出一条 */
  it('生词本里没有这个词 → 什么都不做，返回 false', () => {
    expect(syncVocabExplain(db, { term: 'went', explain: explainOf('x'), dict })).toBe(false)
    expect(listVocab(db)).toHaveLength(0)
  })

  /**
   * ⚠️⚠️ 这一条就是"用谁去找"那件事（§6.4 的折叠）。
   *
   * 缓存那一行的 term 是**原型 `go`**，而生词本里存的是用户收藏的 `went`。
   * 拿 `go` 来找的表现是 `findVocabByTerm` 返回 null、这个函数安静地什么都不做
   * ——"重新解词之后生词本里还是旧的"，没有任何报错。
   */
  it('用用户查的那个词形能找到；用折叠后的原型找不到', () => {
    saveVocab(db, card({ term: 'went', explain: explainOf('旧的') }), NOW, dict)

    expect(syncVocabExplain(db, { term: 'go', explain: explainOf('原型那一篇'), dict })).toBe(false)
    expect(findVocabByTerm(db, 'went')!.card.explain!.text).toBe('旧的')

    expect(syncVocabExplain(db, { term: 'went', explain: explainOf('新的'), dict })).toBe(true)
    expect(findVocabByTerm(db, 'went')!.card.explain!.text).toBe('新的')
  })

  it('search_text 跟着重算：按新讲解里的说法搜得到，按旧的搜不到', () => {
    saveVocab(db, card({ term: 'went', explain: explainOf('旧讲解里提到了独木舟') }), NOW, dict)
    syncVocabExplain(db, { term: 'went', explain: explainOf('新讲解里提到了热气球'), dict })

    const got = findVocabByTerm(db, 'went')!
    expect(got.searchText).toContain('热气球')
    expect(got.searchText).not.toContain('独木舟')
    // ⚠️ 重算不许把词典释义丢掉——丢了就是"重新解词之后按中文搜不到了"
    expect(got.searchText).toContain('go 的过去式')
  })
})

/**
 * 给老行回填 `search_text`（v2.1-M3-5，Xixi 2026-11-06 要求覆盖）。
 *
 * 记忆点：**测试要覆盖库里已有的旧数据**。补列只是把列加出来，老行是 NULL——
 * 不回填的表现是**升级之前收藏的词全都搜不到**，而界面上只显示"没有匹配"。
 */
describe('backfillSearchText', () => {
  const dict = fakeDict({ college: ['n. 大学, 学院'], bank: ['n. 银行'] })

  /** 把库里现有行的 search_text 清掉，模拟"刚补上这一列的老库" */
  function clearSearchText(): void {
    db.prepare('UPDATE vocab_items SET search_text = NULL').run()
  }

  it('老行补上中文释义；补完按中文找得到', () => {
    saveVocab(db, card({ term: 'college' }), NOW, dict)
    saveVocab(db, card({ term: 'bank' }), NOW + 1, dict)
    clearSearchText()
    expect(listVocab(db).every((e) => e.searchText === null)).toBe(true)

    expect(backfillSearchText(db, dict)).toBe(2)
    expect(findVocabByTerm(db, 'college')!.searchText).toContain('大学')
    expect(findVocabByTerm(db, 'bank')!.searchText).toContain('银行')
  })

  it('已经有值的行不重算（只认 IS NULL）', () => {
    const entry = saveVocab(db, card({ term: 'college' }), NOW, dict)
    db.prepare('UPDATE vocab_items SET search_text = ? WHERE id = ?').run('手改过的值', entry.id)

    expect(backfillSearchText(db, dict)).toBe(0)
    expect(findVocabByTerm(db, 'college')!.searchText).toBe('手改过的值')
  })

  it('空库 / 跑第二遍都是 0，不抛', () => {
    expect(backfillSearchText(db, dict)).toBe(0)
    saveVocab(db, card({ term: 'college' }), NOW, dict)
    expect(backfillSearchText(db, dict)).toBe(0)
  })

  it('回填也把讲解快照拼进去（老库里收藏过带讲解的词）', () => {
    saveVocab(db, card({ term: 'college', explain: explainOf('讲解里说到了选课') }), NOW, dict)
    clearSearchText()
    backfillSearchText(db, dict)
    expect(findVocabByTerm(db, 'college')!.searchText).toContain('选课')
  })

  /**
   * ⚠️ 一行坏了不能把整批带崩：老库里真的有 `card_json = '{}'` 这种行
   * （见 db.test.ts 的老库用例）。整批抛出去的表现是**应用起不来**，
   * 而起因只是某一条生词的 JSON 有问题。
   */
  it('card_json 坏掉的行跳过，其余照样补上', () => {
    saveVocab(db, card({ term: 'college' }), NOW, dict)
    db.prepare(
      "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('broken', 'word', '不是 JSON', ?)",
    ).run(NOW)
    db.prepare(
      "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('empty', 'word', '{}', ?)",
    ).run(NOW)
    clearSearchText()

    // college 和 empty 补上了（'{}' 拼得出词条），'不是 JSON' 那行跳过
    expect(backfillSearchText(db, dict)).toBe(2)

    /*
      ⚠️ 这里刻意**直接读 SQL**，不走 findVocabByTerm：那条路会 JSON.parse
      每一行（toEntry），坏行上照样抛——那是它从 M6 起就有的性质，
      和这一条要验的"回填不被一行坏数据带崩"是两件事。
    */
    const rows = db.prepare('SELECT term, search_text FROM vocab_items').all() as Array<{
      term: string
      search_text: string | null
    }>
    const byTerm = new Map(rows.map((r) => [r.term, r.search_text]))
    expect(byTerm.get('college')).toContain('大学')
    // 连 term 都没有的那张空卡（card_json = '{}'），至少要能按词条搜到
    expect(byTerm.get('empty')).toBe('empty')
    expect(byTerm.get('broken')).toBeNull()
  })
})
