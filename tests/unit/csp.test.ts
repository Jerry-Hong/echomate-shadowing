import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 渲染进程的 CSP（`src/index.html` 的 meta）—— v2.1-M7-5d 建、M7-5e 改。
 *
 * ## 来历
 *
 * M7-5d 为「在线真人发音」给 `media-src` 多放行了 `https://api.dictionaryapi.dev`（BACKLOG #80）。
 * M7-7 在 P4 上真机测出：那边给的录音地址本身就是 404（返回 HTML 页面），放行了也播不出来。
 * M7-5e 把整个功能删了（ADR-8），放行也收回。
 *
 * ## 这里钉什么
 *
 * `media-src` **恰好**是 `'self'` 和 `blob:` 两项（回听录音用 `blob:`，`src/store/player.ts`）。
 * 以后谁再往里加外网音频来源，这条会红——那时先看 ADR-8：要恢复真人发音，
 * 前提是先有一个能用的录音来源，并且要真机证过播得出来。
 *
 * 打包版用的是 `out/renderer/index.html`，由 electron-vite 原样带过去（M7-7 排查时核过两边 meta 一致）。
 */

const html = readFileSync(join(import.meta.dirname, '../../src/index.html'), 'utf8')

/** 取出 CSP meta 的 content，按 `;` 拆成 指令 → 取值列表 */
function parseCsp(source: string): Map<string, string[]> {
  const m = source.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/)
  if (!m) throw new Error('src/index.html 里找不到 CSP 的 meta')
  const map = new Map<string, string[]>()
  for (const part of m[1].split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const [name, ...values] = tokens
    map.set(name, values)
  }
  return map
}

describe('渲染进程 CSP（src/index.html）', () => {
  const csp = parseCsp(html)

  /** 哨兵：解析器真的读到了那段 meta（不然下面的断言可能在一个空表上空验） */
  it('哨兵：解析得到 default-src / script-src / frame-src', () => {
    expect(csp.get('default-src')).toEqual(["'self'"])
    expect(csp.get('script-src')).toContain('https://www.youtube.com')
    expect(csp.get('frame-src')).toContain('https://www.youtube.com')
  })

  it("media-src 恰好是 'self'、blob: 两项（不放行任何外网音频，ADR-8）", () => {
    const media = csp.get('media-src')
    expect(media, '没有 media-src 指令').toBeDefined()
    expect(
      [...new Set(media)].sort(),
      '要放行外网音频来源之前先看 ADR-8（v2.1-M7-5e 删了在线真人发音）',
    ).toEqual(["'self'", 'blob:'].sort())
    expect(media, 'media-src 里有重复项').toHaveLength(2)
  })
})
