import type { LookupCard } from '@shared/types'
import { buildSearchText, dictTranslationsOf } from '@shared/vocab-search'
import { describe, expect, it } from 'vitest'

/**
 * 生词本搜索用的那一团文本（v2.1-M3-5，TDD §6.8）。
 *
 * ## 这一组为什么重要
 *
 * v2.1 的卡片**里面什么都没有**：`senses` / `expressions` 都是空的（词典内容
 * 可重新推导、刻意不存）。而"想得起中文、想不起英文"是查生词本最常见的记法——
 * 这一列要是拼漏了中文释义，表现是**按中文一个词都搜不到**，
 * 不报错、界面上只显示"没有匹配"，看上去像是搜索功能本身坏了。
 *
 * ⚠️ 这一组全绿不等于搜得到：收藏时有没有真的拼、拼完有没有存进库、
 * 搜索那一侧有没有真的用它，都要靠 vocab.test.ts 和 e2e（§2.4）。
 */

const base: LookupCard = {
  term: 'college',
  kind: 'word',
  context: 'I never graduated from college.',
  videoId: 'vid-A',
  pronunciation: { ipa: null, audioUrl: null, source: null },
  senses: [],
  expressions: [],
  sentence: null,
  ai: null,
  explain: null,
  createdAt: 1_700_000_000_000,
}

describe('buildSearchText', () => {
  it('词条本身一定在里面', () => {
    expect(buildSearchText(base, [])).toContain('college')
  })

  it('原句在里面（"只记得在哪句话里见过"那种记法）', () => {
    expect(buildSearchText(base, [])).toContain('I never graduated from college.')
  })

  /** ⚠️⚠️ Xixi 2026-11-06 定的那条：按中文搜得到新收藏的词 */
  it('词典中文释义在里面', () => {
    const text = buildSearchText(base, ['n. 大学, 学院', 'n. 学会'])
    expect(text).toContain('大学')
    expect(text).toContain('学院')
  })

  it('讲解全文在里面（记得讲解里提过的某个说法）', () => {
    const text = buildSearchText(
      {
        ...base,
        explain: {
          text: '**核心意思**：泛指高等院校，日常口语里也指本科',
          model: 'm',
          promptVersion: 1,
          createdAt: 1,
        },
      },
      [],
    )
    expect(text).toContain('高等院校')
  })

  /**
   * v2 存下来的老卡片里 senses / expressions 真有内容。
   * 不拼的话，老用户升级之后**反而**搜不到了——而他以前搜得到。
   */
  it('老卡片的 senses / expressions / 整句解析也拼进去', () => {
    const text = buildSearchText(
      {
        ...base,
        senses: [{ zh: '意外之喜', example: 'What a serendipity!', exampleZh: '真是意外之喜' }],
        expressions: [{ text: 'by serendipity', register: '日常口语', zh: '机缘巧合地' }],
        sentence: {
          translation: '我从没从大学毕业',
          analysis: '这句的语气是自嘲',
          points: [{ text: 'graduate from', kind: '搭配', zh: '从……毕业' }],
        },
      },
      [],
    )
    for (const needle of [
      '意外之喜',
      'by serendipity',
      '机缘巧合地',
      '我从没从大学毕业',
      '自嘲',
      'graduate from',
      '从……毕业',
    ]) {
      expect(text).toContain(needle)
    }
  })

  it('没有的那几样不留空行（空串不参与）', () => {
    const text = buildSearchText({ ...base, context: null }, [])
    expect(text).toBe('college')
  })

  /**
   * 大小写归一留给比较那一侧（`matchesQuery` 两边都 toLowerCase）。
   * 这里存小写的话，"为什么这个词搜不到"最快的查法——把这一行打出来读一遍——
   * 就没法用了。
   */
  it('不转小写：这一列要能用眼睛读', () => {
    expect(buildSearchText({ ...base, term: 'College' }, [])).toContain('College')
  })
})

describe('dictTranslationsOf', () => {
  it('没有词典 → 空数组（词典不在时照样要能收藏）', () => {
    expect(dictTranslationsOf(null, 'college')).toEqual([])
  })

  it('查到了 → 只要释义那一列，顺带去掉空白', () => {
    const dict = { lookup: () => ({ entries: [{ translation: ' n. 大学 ' }, { translation: '' }] }) }
    expect(dictTranslationsOf(dict, 'college')).toEqual(['n. 大学'])
  })

  /** 查词典失败绝不该让收藏失败——代价只是这一行按中文搜不到 */
  it('词典抛异常 → 空数组，不往外抛', () => {
    const dict = {
      lookup: () => {
        throw new Error('dict.db 坏了')
      },
    }
    expect(() => dictTranslationsOf(dict, 'college')).not.toThrow()
    expect(dictTranslationsOf(dict, 'college')).toEqual([])
  })
})
