import { useEffect, useState } from 'react'
import type { DictLookupResult, LookupCard } from '@shared/types'

/**
 * 为一张**没有 AI 讲解**的卡片重新查一次词典（v2.1-M2-3）。
 *
 * ## 为什么要重新查，而不是存下来
 *
 * 收藏纯词典结果时，卡片里**不存词典内容**（A 方案，2026-11-03 Xixi 定）：
 * `dict.db` 随包带、一次查询 0.003 ms、不联网，存一份副本只会在换词典版本后
 * 变成陈旧数据。所以 PRD §9.3 那句"没有 AI 讲解就显示词典内容"是在**显示时**兑现的。
 *
 * ⚠️ 这不违反 PRD §9.3 的"不做复习时现场调 AI 生成讲解"——那条针对的是 AI
 * （要联网、要花钱、要等）。查本地词典是离线的、微秒级的，复习照样能离线、能快。
 *
 * `ai !== null` 的卡片不查：它有自己的讲解，词典那一块是多余的噪音。
 */
export function useDictLookup(card: LookupCard | null | undefined): DictLookupResult | null {
  const [dict, setDict] = useState<DictLookupResult | null>(null)
  const term = card && card.ai === null && card.kind !== 'sentence' ? card.term : null

  useEffect(() => {
    if (!term) {
      setDict(null)
      return
    }
    let alive = true
    void window.api
      .dictLookup(term)
      // 换了一条就把结果丢掉，否则上一条的释义会贴到下一张卡上
      .then((res) => {
        if (alive) setDict(res.ok ? res.result : null)
      })
      .catch(() => {
        // 查不到词典不该让复习页挂掉，显示成"没有词典内容"就好
        if (alive) setDict(null)
      })
    return () => {
      alive = false
    }
  }, [term])

  return dict
}
