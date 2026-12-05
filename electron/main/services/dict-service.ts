import type { LemmaRef, LemmaResolver } from '@shared/explain-key'
import type { DictLookupResult, DictStatus } from '@shared/types'
import { kindLabel } from '@shared/kind-label'
import { MAX_LOOKUP_CHARS } from '@shared/lookup'
import { caseVariants, normalizeApostrophes } from './dict-query'
import { dictPathCandidates, openLocalDict, type LocalDict } from './local-dict'

/**
 * 本地词典的业务层（v2.1-M2-3，TDD §5.6）。
 *
 * 和 captions-service / lookup-service 一样**刻意不 import electron**：
 * 主进程只负责把 IPC 接到它身上，这一层可以完整单测。
 *
 * ## 它为什么和 lookup-service 分开
 *
 * 这一层**完全不碰 LLM、也完全不联网**。§5.5 要求"没配 key 时查词完整可用"，
 * 而保证这件事最可靠的办法不是在 lookup-service 里小心绕开 provider，
 * 是让词典根本不在那条代码路径上。
 *
 * ⚠️ 变形键的中文名（`kindLabel`）在 `@shared/kind-label`：讲解那一侧
 * （`explain-key`）也要用同一张表，见那个文件开头的说明。
 */

/**
 * ⚠️ `DictService` 同时是 `LemmaResolver`（v2.1-M3-2，§6.4）。
 *
 * 讲解缓存的折叠规则要问词典两件事（"自己是不是词条"、"原型是谁"），
 * 而那两件事**必须和词典查询用同一套大小写优先级**——所以接在同一个
 * service 上，而不是让 explain-service 自己再开一个词典连接：
 * 两套口径漂开的表现是"词典卡片说 saw = 锯子，讲解在讲 see"，不报错。
 */
export interface DictService extends LemmaResolver {
  lookup(term: string): DictLookupResult
  status(): DictStatus
  close(): void
}

/** 开不开得起来都返回一个可用的 service；词典不在就一直返回"查不到" */
export function createDictService(
  opts: { resourcesPath?: string; cwd?: string; env?: Record<string, string | undefined> } = {},
): DictService {
  const dict: LocalDict | null = openLocalDict(opts)

  return {
    lookup(rawTerm: string): DictLookupResult {
      /*
        ⚠️ 撇号在这里就归一（弯 ’ → 直 '）。

        不归一的话 `term` 留着弯撇号、而库里命中的词条是直撇号，
        界面拿这两个字符串比"命中的是不是你查的那个词"会判成**不是**，
        于是 `it’s` 的音标被当成"别人的音标"藏掉了。
        查询路径本来就按归一后的形式查（见 lookupIn），这里跟上同一个口径。
      */
      const term = normalizeApostrophes(rawTerm).trim().replace(/\s+/g, ' ')
      const miss: DictLookupResult = {
        term,
        step: null,
        entries: [],
        expandedTo: null,
        expandedNote: null,
        also: [],
      }

      /*
        太长的输入直接当查不到，不去查库。
        和 lookup-service 用同一个上限：两处用不同的数字的话，会出现
        "AI 肯说、词典不肯查"这种对用户完全无法解释的状态。
      */
      if (!term || term.length > MAX_LOOKUP_CHARS) return miss
      if (!dict) return miss

      const hit = dict.lookup(term)
      if (!hit) return miss

      return {
        term,
        step: hit.step,
        entries: hit.entries.map((e) => ({
          word: e.word,
          phonetic: e.phonetic,
          translation: e.translation,
        })),
        expandedTo: hit.expandedTo ?? null,
        expandedNote: hit.expandedNote ?? null,
        also: hit.also.map((a) => ({
          word: a.word,
          kindLabel: kindLabel(a.kind),
          phonetic: a.entry.phonetic,
          translation: a.entry.translation,
        })),
      }
    },

    /**
     * 这个词形自己是不是词条（`LemmaResolver`，§6.4 规则 2）。
     *
     * 四种大小写都试，顺序和 `lookupIn` 的 ① ② 两步**完全一致**——
     * 折叠的判据必须和词典自己的"原样命中优先"是同一套。
     */
    isHeadword(form: string): boolean {
      if (!dict) return false
      const word = normalizeApostrophes(form).trim()
      if (!word || word.length > MAX_LOOKUP_CHARS) return false
      return caseVariants(word).some((v) => dict.entry(v) !== null)
    },

    /**
     * 这个词形的原型们（`LemmaResolver`，§6.4 规则 3/4）。
     *
     * ⚠️ 和 `viaLemma` 一样**每种大小写都去问一遍还原表**，而且只留
     * "原型在本档里真的有词条"的那些：给不出原型是什么意思的关系，
     * 折过去只会把讲解挂到一个查不到的词上。
     * 重复的原型由 `explainKeyOf` 去重（它要靠个数判断折不折）。
     */
    lemmas(form: string): LemmaRef[] {
      if (!dict) return []
      const word = normalizeApostrophes(form).trim()
      if (!word || word.length > MAX_LOOKUP_CHARS) return []

      const out: LemmaRef[] = []
      for (const v of caseVariants(word)) {
        for (const ref of dict.lemmasOf(v)) {
          const entry = dict.entry(ref.word) ?? dict.entry(ref.word.toLowerCase())
          if (!entry) continue
          out.push({ word: entry.word, kind: ref.kind })
        }
      }
      return out
    },

    status(): DictStatus {
      if (!dict) {
        // 去哪儿找过了 —— 没有这个，"词典不在"这条提示没法操作
        return { present: false, triedPaths: dictPathCandidates(opts) }
      }
      const meta = dict.meta()
      return {
        present: true,
        path: dict.path,
        entries: Number(meta.entries ?? 0),
        lemmaRows: Number(meta.lemmaRows ?? 0),
        tier: meta.tier ?? '',
        sourceCommit: meta.sourceCommit ?? '',
      }
    },

    close() {
      dict?.close()
    },
  }
}
