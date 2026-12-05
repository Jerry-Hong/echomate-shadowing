import type { LookupKind } from './types'

/**
 * 弯撇号（U+2019 ’）统一成直撇号（'）。
 *
 * ⚠️ **这不是洁癖，是一个已经发生的缺陷。** ECDICT 的词条用直撇号存
 * （`I'm` / `don't` / `it's` 查得到），而**补标点那一步是 LLM 生成的文本，
 * 它想用哪种撇号就用哪种**。2026-11-03 在真实语料上实测到的现场：
 * `it's`（直）命中，`it’s`（弯）不命中——同一个词，只因为引号样式不同。
 *
 * 今天它只值 0.00 个百分点（整个语料里只有 1 个词形 2 次），
 * 留着这条是因为**它是个定时炸弹**：哪天补标点的模型换一种风格、
 * 整篇都输出弯撇号，所有带撇号的缩写会一起查不到（那一类值 1.5 个点以上，
 * 见 §5.1b "② 额外收带撇号词条"那一行），而且**不会有任何报错**。
 *
 * ⚠️ 2026-11-06（v2.1-M3-2）从 `dict-query.ts` 挪到 shared：
 * AI 讲解的缓存键也要走这一条（`explain-key.ts`）。两处各写一份正则的话，
 * 哪天只改了一处，表现是"词典查得到、但缓存按另一个键存"——同一个词存两行，
 * 而且**不报错**。`dict-query.ts` 仍然原样 re-export，老的 import 路径不变。
 */
export function normalizeApostrophes(word: string): string {
  return word.replace(/[’ʼ]/g, "'")
}

/** 选中文本能查多长。太长的不是"查词"，是让模型总结整段，成本和质量都不对 */
export const MAX_LOOKUP_CHARS = 400

/**
 * 从选中的文本推断查的是词、词组还是句子。
 * 放在 shared 里是为了渲染进程和主进程用同一套判断——
 * 两边各写一套的话，界面标"词组"、prompt 却按句子解释。
 */
export function inferLookupKind(text: string): LookupKind {
  const t = text.trim()
  const words = t.split(/\s+/).filter(Boolean)

  if (words.length <= 1) return 'word'
  // 句末标点是最强的信号；没有标点时按长度兜底
  if (/[.!?…]["')\]]?$/.test(t) || words.length > 6) return 'sentence'
  return 'phrase'
}

/**
 * 清理选中的文本：压缩空白、去掉两端的标点。
 * 双击选词经常会把尾随的逗号或引号带进来，直接拿去查会变成另一个词条。
 *
 * 注意句末的 . ! ? 会**保留**——inferLookupKind 要靠它判断这是不是一句话。
 * 因此它不适合当查重键，查重一律走 lookupKey()。
 */
export function cleanSelection(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  // 只剥两端，中间的标点（don't、well-known）必须留着
  return collapsed.replace(/^["'“”‘’(\[\-–—,.;:!?]+/, '').replace(/["'“”‘’)\]\-–—,;:]+$/, '').trim()
}

/**
 * 生词本的查重键。**存的时候存原样，只有比对时走这个函数。**
 *
 * 为什么要单独一个：查重键如果直接用清理后的文本，句末标点就会参与比较——
 * 双击选中 "graduated" 和拖选到 "graduated." 会变成两个词条，
 * 同一句话少框一个句号就查不到自己昨天收藏的卡片。实测就是这么漏的。
 * 大小写、空白、两端标点都不该影响"是不是同一个词条"。
 */
export function lookupKey(term: string): string {
  return term
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    // 两端的标点全部剥掉，这次连句末的 . ! ? … 一起
    .replace(/^["'“”‘’(\[\-–—,.;:!?…]+/, '')
    .replace(/["'“”‘’)\]\-–—,.;:!?…]+$/, '')
    .trim()
}
