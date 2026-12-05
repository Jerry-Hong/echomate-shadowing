import {
  ABOUT_ME_MAX_CHARS,
  ABOUT_ME_PRIVACY,
  NOT_OUTBOUND,
  OUTBOUND_PHRASES,
  aboutMeLength,
  sanitizeAboutMe,
} from '@shared/about-me'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  ABOUT_ME_MARKER,
  buildExplainUser,
  type ExplainUserInput,
} from '../../electron/main/services/llm/prompt'
import { readAboutMe, writeAboutMe } from '../../electron/main/services/settings'

/**
 * 「关于我」（v2.1-M4-4，TDD §7.2）。全部离线。
 *
 * 这一组盯的是"错了也不报错"的那几件：
 *   · 空值时提示词必须和没有这个功能时**逐字相同**（否则每个没填的用户都在白发一段空话）；
 *   · 500 字上限在存 / 读 / 拼提示词三处是同一个口径；
 *   · 隐私说明列出的"会发送什么"和 `buildExplainUser` 真正发的**对得上**。
 */

describe('sanitizeAboutMe', () => {
  it('首尾空白去掉，中间的换行保留', () => {
    expect(sanitizeAboutMe('  在美国生活\n做软件开发  \n')).toBe('在美国生活\n做软件开发')
  })

  it('空 / 全空白 / 非字符串 → 空串（= 不发）', () => {
    expect(sanitizeAboutMe('')).toBe('')
    expect(sanitizeAboutMe(' \n\t ')).toBe('')
    expect(sanitizeAboutMe(null)).toBe('')
    expect(sanitizeAboutMe(undefined)).toBe('')
    expect(sanitizeAboutMe(42)).toBe('')
  })

  it('正好 500 字原样保留；501 字截成 500', () => {
    const exactly = '字'.repeat(ABOUT_ME_MAX_CHARS)
    expect(sanitizeAboutMe(exactly)).toBe(exactly)
    expect(aboutMeLength(sanitizeAboutMe(exactly + '多'))).toBe(ABOUT_ME_MAX_CHARS)
  })

  it('⚠️ 按字符数，emoji 算 1 个、不会被切成半个', () => {
    // 499 个字 + 2 个 emoji：按 UTF-16 长度截会在第二个 emoji 中间切开，留下孤立代理项
    const raw = '字'.repeat(ABOUT_ME_MAX_CHARS - 1) + '😀😀'
    const clean = sanitizeAboutMe(raw)
    expect(aboutMeLength(clean)).toBe(ABOUT_ME_MAX_CHARS)
    expect(clean.endsWith('😀')).toBe(true)
    // 没有落单的代理项
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clean)).toBe(false)
  })
})

describe('settings：lookup.aboutMe', () => {
  let dir: string
  let db: Db

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-about-me-'))
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('缺省为空（占位提示不是值）', () => {
    expect(readAboutMe(db)).toBe('')
  })

  it('写进去读得回来；写入时清理，返回的是实际存下的那份', () => {
    expect(writeAboutMe(db, '  做软件开发  ')).toBe('做软件开发')
    expect(readAboutMe(db)).toBe('做软件开发')
  })

  it('存成空串 = 清掉', () => {
    writeAboutMe(db, '做软件开发')
    writeAboutMe(db, '   ')
    expect(readAboutMe(db)).toBe('')
  })

  it('⚠️ 库里存着超长值（手改过 / 别的入口没拦）：读出来也截到 500', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('lookup.aboutMe', ?)").run(
      '字'.repeat(800),
    )
    expect(aboutMeLength(readAboutMe(db))).toBe(ABOUT_ME_MAX_CHARS)
  })
})

describe('buildExplainUser：【关于我】', () => {
  const base = { term: 'go', kind: 'word' as const, context: 'I went to see him.' }

  it('有内容 → 带上【关于我】段，内容原样', () => {
    const user = buildExplainUser({ ...base, aboutMe: '在美国生活，做软件开发' })
    expect(user).toContain(`${ABOUT_ME_MARKER}在美国生活，做软件开发`)
    expect(user).toContain('不要复述这段话')
  })

  it('⚠️ 空 / null / 全空白 / 不传 → 和没有这个功能时逐字相同', () => {
    const without = buildExplainUser(base)
    for (const aboutMe of ['', '  \n ', null, undefined]) {
      expect(buildExplainUser({ ...base, aboutMe })).toBe(without)
    }
    expect(without).not.toContain(ABOUT_ME_MARKER)
  })

  it('三类都带（句子也带）', () => {
    for (const kind of ['word', 'phrase', 'sentence'] as const) {
      expect(buildExplainUser({ term: 'x', kind, aboutMe: '做软件开发' })).toContain(ABOUT_ME_MARKER)
    }
  })

  it('拼提示词时再清理一次：调用方传进超长值，发出去的也只有 500 字', () => {
    const user = buildExplainUser({ ...base, aboutMe: '字'.repeat(800) })
    const line = user.split('\n').find((l) => l.startsWith(ABOUT_ME_MARKER))!
    expect(aboutMeLength(line.slice(ABOUT_ME_MARKER.length))).toBe(ABOUT_ME_MAX_CHARS)
  })
})

/**
 * ⚠️⚠️ **隐私说明列出的内容，和 `buildExplainUser` 真正发出去的字段对得上**
 * （Xixi 2026-11-13 要求；原定"最晚 M4-6 收尾补上"，M4-4 就做了）。
 *
 * 少说一样的后果不是报错，是用户在某天发现自己的东西被发出去了。三道检查：
 *
 *   1. `FULL_INPUT` 用 `satisfies Required<ExplainUserInput>` 写死**所有**输入字段——
 *      M4-5 / M4-6 往 `ExplainUserInput` 加字段而这里不加，`tsc --noEmit` 当场报错；
 *   2. 每个字段要么在 `OUTBOUND_PHRASES` 里（会发出去），要么在 `NOT_OUTBOUND` 里写明理由；
 *   3. 每个"会发出去"的字段：它的值真的出现在 user 消息里，它对应的那几个字真的出现在
 *      `ABOUT_ME_PRIVACY` 里。
 *
 * ⚠️ 第 1 道只有 `tsc` 管得到（vitest 不做类型检查），所以每一步都要跑 `npx tsc --noEmit`。
 */
describe('隐私说明 ↔ buildExplainUser 的字段', () => {
  const FULL_INPUT = {
    term: 'TERM_VALUE',
    kind: 'word',
    context: 'CONTEXT_VALUE',
    videoTitle: 'TITLE_VALUE',
    neighbors: { before: ['BEFORE_VALUE'], after: ['AFTER_VALUE'] },
    recentVocab: ['RECENT_VALUE'],
    aboutMe: 'ABOUT_ME_VALUE',
  } satisfies Required<ExplainUserInput>

  /** 一个字段"真的发出去了"要看哪几串：字符串就是它本身，数组是每一项，前后句是里面每一句 */
  const sentValues = (field: keyof typeof FULL_INPUT): string[] => {
    const v = FULL_INPUT[field]
    if (typeof v === 'string') return [v]
    if (Array.isArray(v)) return [...v]
    return [...v.before, ...v.after]
  }

  const fields = Object.keys(FULL_INPUT) as Array<keyof ExplainUserInput>

  it('每个输入字段都有归属：要么会发出去（列在隐私说明里），要么写明为什么不算', () => {
    for (const f of fields) {
      const listed = f in OUTBOUND_PHRASES || f in NOT_OUTBOUND
      expect(listed, `字段 ${f} 既不在 OUTBOUND_PHRASES 也不在 NOT_OUTBOUND`).toBe(true)
    }
  })

  it('对照表里没有已经不存在的字段（删字段时也要跟着删说明）', () => {
    for (const f of [...Object.keys(OUTBOUND_PHRASES), ...Object.keys(NOT_OUTBOUND)]) {
      expect(fields, `对照表里的 ${f} 已经不是 buildExplainUser 的字段了`).toContain(f)
    }
  })

  it.each(Object.entries(OUTBOUND_PHRASES))(
    '%s：值真的进了 user 消息，而且隐私说明里写了「%s」',
    (field, phrase) => {
      const user = buildExplainUser(FULL_INPUT)
      for (const v of sentValues(field as keyof typeof FULL_INPUT)) expect(user).toContain(v)
      expect(ABOUT_ME_PRIVACY).toContain(phrase)
    },
  )
})
