import type { DictLookupResult, Pronunciation } from '@shared/types'
import { assertNetworkAllowed } from './no-network'

/**
 * 音标与发音来源。
 *
 * 产品上的硬规定：**发音只信词典，不信 LLM**。
 * 释义错了读者一眼能看出来，音标错了会被直接读进嘴里，而且会一直错下去。
 * 所以这条链路和 LLM 完全分开，查不到就如实显示"无"。
 */

export const EMPTY_PRONUNCIATION: Pronunciation = { ipa: null, audioUrl: null, source: null }

export interface DictionarySource {
  /** 查不到、超时、服务挂了都返回空音标，**绝不抛异常**——发音缺失不该让整张卡片失败 */
  lookup(term: string): Promise<Pronunciation>
}

const TIMEOUT_MS = 8000

async function getJson(url: string): Promise<unknown | null> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ac.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

interface FreeDictEntry {
  phonetic?: string
  phonetics?: Array<{ text?: string; audio?: string }>
}

/**
 * 主用 dictionaryapi.dev（有音标也有发音音频），
 * 不通时退到 Wiktionary 取音标（只有音标，没有音频）。
 *
 * 为什么要退路：实测这台机器访问不到 dictionaryapi.dev（DNS 正常、TCP 能连上、
 * 但收不到响应）。只挂一个源的话，查词的音标能力就等于零。
 */
export class FreeDictionarySource implements DictionarySource {
  async lookup(term: string): Promise<Pronunciation> {
    const word = encodeURIComponent(term.trim().toLowerCase())
    if (!word) return EMPTY_PRONUNCIATION

    return (await this.fromFreeDictionary(word)) ?? (await this.fromWiktionary(word)) ?? EMPTY_PRONUNCIATION
  }

  private async fromFreeDictionary(word: string): Promise<Pronunciation | null> {
    const data = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${word}`)
    if (!Array.isArray(data) || data.length === 0) return null

    const entry = data[0] as FreeDictEntry
    const list = entry.phonetics ?? []
    const ipa = list.find((p) => p.text?.trim())?.text?.trim() ?? entry.phonetic?.trim() ?? null
    const audioUrl = list.find((p) => p.audio?.trim())?.audio?.trim() ?? null

    if (!ipa && !audioUrl) return null
    return { ipa: ipa || null, audioUrl, source: 'dictionaryapi.dev' }
  }

  private async fromWiktionary(word: string): Promise<Pronunciation | null> {
    const data = await getJson(
      `https://en.wiktionary.org/w/api.php?action=parse&page=${word}&prop=wikitext&format=json&formatversion=2&origin=*`,
    )
    const wikitext = (data as { parse?: { wikitext?: string } } | null)?.parse?.wikitext
    if (typeof wikitext !== 'string') return null

    // {{IPA|en|/ˈwɜːd/}} —— 只取第一个英文条目的音标
    const m = /\{\{IPA\|en\|([^}|]+)/.exec(wikitext)
    const ipa = m?.[1]?.trim()
    if (!ipa) return null

    return { ipa, audioUrl: null, source: 'wiktionary.org' }
  }
}

/**
 * 本地 `dict.db` 的音标（v2.1-M2-3，§5.4 的「B 保底」那一半）。
 *
 * ## 为什么把在线词典从这条路上摘掉了（2026-11-03 Xixi 定）
 *
 * v2 的音标来自 dictionaryapi.dev，退路是 Wiktionary。两个问题：
 * ① **这台机器实测访问不到 dictionaryapi.dev**（DNS 正常、TCP 能连、收不到响应），
 *    所以每次查词都在等一个超时；
 * ② 摘掉之后**查词变成完全离线**——§5.5 本来只要求"不碰 LLM"，现在顺带"也不碰网络"。
 *
 * `dict.db` 的 60,916 个词条里有 47,450 个带音标（2026-11-03 实测），
 * 查不到音标就如实返回空，界面显示"词典未收录音标"。
 *
 * ⚠️ **`audioUrl` 在这一步永远是 `null`**：本地词典只有音标没有音频（§5.1）。
 * 能出声全靠渲染进程的 `speechSynthesis` 系统朗读（M2-5，§5.4）。
 * M2-5 曾加过「在线真人发音」（dictionaryapi.dev 的录音），**v2.1-M7-5e 整个删掉了**：
 * 那个来源给的录音地址在它服务器上是 404（M7-7 ⑬ 真机实测），发音只用系统朗读（ADR-8）。
 *
 * 为什么仍然实现 `DictionarySource` 这个接口而不是另起一套：
 * `lookupTerm` 的签名、它的单测替身、`SHADOW_FAKE_DICT` 那套 e2e 替身
 * 全都挂在这个接口上。换实现而不换接口，这些一个字都不用改。
 */
export class LocalDictionarySource implements DictionarySource {
  constructor(private readonly dict: { lookup(term: string): DictLookupResult }) {}

  async lookup(term: string): Promise<Pronunciation> {
    const hit = this.dict.lookup(term)
    /*
      ⚠️⚠️ **只有"命中的词就是查的那个词"时才给音标。**

      第一版的注释写着"词形还原拿到原型的音标是对的"——**那是错的**，
      2026-11-04 看截图时抓到：查 `went` 会印出 `go` 的音标 /ɡəu/，
      查 `gonna` 会印出展开式里 `going` 的 /ˈgəuiŋ/（gonna 读 /ˈɡɒnə/）。

      这条文件头那段红线说得很清楚：释义错了一眼能看出来，
      **音标错了会被直接读进嘴里，而且会一直错下去**。
      宁可返回空（界面显示"词典未收录音标"），也不拿另一个词的音标顶替。
    */
    const want = term.trim().toLowerCase()
    const own = hit.entries.find((e) => e.word.toLowerCase() === want && e.phonetic.trim())
    if (!own) return EMPTY_PRONUNCIATION
    return { ipa: own.phonetic.trim(), audioUrl: null, source: 'ECDICT' }
  }
}

/** E2E 替身：固定音标，不联网 */
export class FixtureDictionarySource implements DictionarySource {
  constructor(private readonly empty = false) {}

  async lookup(term: string): Promise<Pronunciation> {
    if (this.empty) return EMPTY_PRONUNCIATION
    return {
      ipa: `/ˈfeɪk-${term.trim().toLowerCase()}/`,
      audioUrl: 'https://example.invalid/fake.mp3',
      source: 'fixture',
    }
  }
}

/**
 * 音标来源。**v2.1-M2-3 起默认是本地 `dict.db`，不再联网。**
 *
 * @param local 本地词典。传了就用它（正常路径）。
 *   不传的话走 v2 那条在线路径——**现在只有 `tests/smoke/live.test.ts` 还会这么用**，
 *   留着是因为"在线词典还通不通"本身值得偶尔验一次。它返回的 `audioUrl`
 *   **没有任何地方会去播**（v2.1-M7-5e 删了在线真人发音，ADR-8）。
 */
export function createDictionarySource(
  env: Record<string, string | undefined> = process.env,
  local?: { lookup(term: string): DictLookupResult },
): DictionarySource {
  const fake = env.SHADOW_FAKE_DICT
  if (fake === 'none') return new FixtureDictionarySource(true)
  if (fake && fake !== '0') return new FixtureDictionarySource()

  if (local) return new LocalDictionarySource(local)

  // 网络闸（v2 §2.1）。词典不会触发 YouTube 的限流，但它照样是个真实外网出口——
  // 离线测试里出现它，说明某条路径没走替身。拦在工厂，理由见 no-network.ts
  //
  // ⚠️ M2-3 之后**正常路径走不到这儿**（上面那个 local 分支接住了）。
  // 这一句仍然留着：它是"哪天有人把在线词典悄悄接回查词主路径"的哨兵。
  assertNetworkAllowed('查词典（dictionaryapi.dev / Wiktionary）', env)
  return new FreeDictionarySource()
}
