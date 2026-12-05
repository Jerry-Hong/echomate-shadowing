import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 「JSON 老路别又长回来」的闸（v2.1-M4-1，TDD §6 的决定 ②）。
 *
 * ── 为什么要这道闸 ──
 * M4-1 删掉的是 `lookup:query` + `lookup-service.lookupTerm` +
 * `llm/json.ts` 的 `parseLookupPayload` + `llm/prompt.ts` 里两套 JSON 契约。
 * 它们从 M3-3 起就没有界面调用方了，挂了一个里程碑才摘——
 * §5.8 偏离 ⑥ 那条教训说的正是这种"留着等于留一条平时不走、坏了才发现的路"。
 *
 * 删完之后**没有任何用例会因为它回来而变红**：加一条 IPC、加一个解析函数，
 * 全套照样绿（它不被任何东西依赖，这正是它当初能烂一个里程碑的原因）。
 * 所以留这道闸：按名字扫一遍产品代码，有就红。
 *
 * ── 这一层**验不到**什么 ──
 * 它只认这几个**名字**。换个名字重写一条"返回整张 LookupCard 的 JSON 通道"
 * 它一声不响。拦得住的是"顺手把删掉的东西贴回来"，拦不住"另起一套"——
 * 后者只能靠 `ipc/lookup.ts` 文件头那段说明和 review。
 * **这是一道便宜的闸，不是设计约束。**
 */

const ROOT = resolve(import.meta.dirname, '../..')

/** 只扫产品代码。测试和文档里当然可以提它们（这个文件自己就在提） */
const DIRS = ['electron', 'src', 'shared']

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(p)
  }
  return out
}

/**
 * 去掉注释再搜。
 *
 * ⚠️ 和 `packaged-testids.test.ts` 里同名的那个一样，这不是洁癖而是**前提**：
 * `ipc/lookup.ts` 和 `shared/types.ts` 的文件头特意留着
 * "`lookup:query` 已摘除"这几段说明（删掉它，下一个人就不知道这条路为什么不该回来）。
 * 不去注释的话，那几段自己就会让这条用例永远红。
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/.*$/gm, '$1')
}

/**
 * 按**词边界**匹配，不用 `includes`。
 *
 * ⚠️ 这一条是踩出来的：`includes('LookupResponse')` 会命中
 * **还在用**的 `DictLookupResponse`（词典那条路的回话类型），
 * 于是整条用例从一开始就是红的，而红的原因和它要防的事毫无关系。
 * `lookup:query` 这种带冒号的也要能匹配，所以边界自己写，不用 `\b`。
 */
function mentions(src: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(src)
}

/** 摘掉的那几样，按"出现在产品代码里就是回来了"列 */
const REMOVED = [
  'lookup:query',
  'lookupTerm',
  'parseLookupPayload',
  'extractJsonObject',
  'lookupSystem',
  'buildLookupUser',
  'LookupPayload',
  'LookupInput',
  'LookupResponse',
]

describe('M4-1 摘掉的 JSON 老路没有回来', () => {
  const files = DIRS.flatMap((d) => walk(resolve(ROOT, d), ['.ts', '.tsx']))

  /** 阳性对照：扫的文件数得是个正常数目，不然"一个都没找到"什么都证明不了 */
  it('真的扫到了产品代码', () => {
    expect(files.length).toBeGreaterThan(50)
    expect(files.map((f) => relative(ROOT, f))).toContain('electron/main/ipc/lookup.ts')
  })

  it.each(REMOVED)('产品代码里不再出现 %s', (name) => {
    const hits = files
      .filter((f) => mentions(stripComments(readFileSync(f, 'utf8')), name))
      .map((f) => relative(ROOT, f))
    expect(hits).toEqual([])
  })

  /** 两个文件被整个删掉了。回来了的话上面那几条也会红，但说清楚更省事 */
  it.each([
    'electron/main/services/lookup-service.ts',
    'electron/main/services/llm/json.ts',
  ])('%s 不存在', (rel) => {
    expect(files.map((f) => relative(ROOT, f))).not.toContain(rel)
  })
})
