import { useEffect } from 'react'
import { describeDue } from '@shared/review'
import type { LookupKind, VocabEntry, VocabItem } from '@shared/types'
import { CardBody } from '../components/CardBody'
import { useDictLookup } from '../hooks/useDictLookup'
import { filterVocab, useVocabStore } from '../store/vocab'

const KIND_LABEL: Record<LookupKind, string> = {
  word: '单词',
  phrase: '词组',
  sentence: '句子',
}

/**
 * 生词本：列出收藏过的全部词条，能搜、能删、能展开看回整张卡片、能跳回原句。
 *
 * 展开的卡片用的是 CardBody——和查词时弹出来的是同一个组件，
 * 所以"收藏时看到什么，回来还是什么"是结构上保证的，不是靠两边手动对齐。
 */
export function VocabPage({ onJump }: { onJump: () => void }) {
  const status = useVocabStore((s) => s.status)
  const items = useVocabStore((s) => s.items)
  const query = useVocabStore((s) => s.query)
  const openId = useVocabStore((s) => s.openId)
  const summary = useVocabStore((s) => s.summary)
  const load = useVocabStore((s) => s.load)
  const setQuery = useVocabStore((s) => s.setQuery)
  const open = useVocabStore((s) => s.open)
  const remove = useVocabStore((s) => s.remove)
  const requestJump = useVocabStore((s) => s.requestJump)

  useEffect(() => {
    void load()
  }, [load])

  const shown = filterVocab(items, query)
  const now = Date.now()

  /** 跳回这条词条来源视频的那一句 */
  const jump = (item: VocabItem) => {
    const videoId = item.entry.card.videoId
    if (!videoId) return
    requestJump({ videoId, needle: item.entry.term })
    onJump()
  }

  return (
    <section
      className="page vocab-page"
      data-testid="vocab-page"
      data-status={status}
      data-ready={status === 'ready'}
      data-count={shown.length}
    >
      <header className="page-head">
        <h1>生词本</h1>
        <span className="badge" data-testid="vocab-total">
          共 {summary.total} 条
        </span>
        <span className="badge" data-testid="vocab-due">
          今天要复习 {summary.due} 条
        </span>
      </header>

      <input
        type="search"
        className="vocab-search"
        data-testid="vocab-search"
        placeholder="搜词条、中文释义或原句…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {status === 'ready' && items.length === 0 && (
        <p className="placeholder" data-testid="vocab-empty">
          还没有收藏过词条。去播放页划选一个词，查完点「收藏到生词本」。
        </p>
      )}

      {status === 'ready' && items.length > 0 && shown.length === 0 && (
        <p className="placeholder" data-testid="vocab-no-match">
          没有匹配「{query}」的词条。
        </p>
      )}

      <ul className="vocab-list" data-testid="vocab-list">
        {shown.map((item) => {
          const expanded = openId === item.entry.id
          return (
            <li
              key={item.entry.id}
              className="vocab-item"
              data-testid="vocab-item"
              data-term={item.entry.term}
              data-kind={item.entry.kind}
              data-expanded={expanded}
            >
              <div className="vocab-row">
                <button
                  type="button"
                  className="vocab-term text-button truncate"
                  data-testid="vocab-open"
                  // 再点一次收起来：列表长了之后，展开的卡片会把后面的条目推得很远
                  onClick={() => open(expanded ? null : item.entry.id)}
                >
                  {item.entry.term}
                </button>
                <span className="badge" data-testid="vocab-kind">
                  {KIND_LABEL[item.entry.kind]}
                </span>
                <span className="badge muted" data-testid="vocab-next-due">
                  {describeDue(item.state.dueAt, now)}
                </span>
                {item.entry.card.videoId && (
                  <button
                    type="button"
                    className="badge"
                    data-testid="vocab-jump"
                    title="跳回这条生词出现的那一句"
                    onClick={() => jump(item)}
                  >
                    回到原句
                  </button>
                )}
                <button
                  type="button"
                  className="badge danger"
                  data-testid="vocab-remove"
                  onClick={() => void remove(item.entry.id)}
                >
                  删除
                </button>
              </div>

              {expanded && <VocabDetail entry={item.entry} />}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/**
 * 展开后的卡片正文。
 *
 * 单独一个组件只为一件事：**hook 不能写在 map 里**。
 * 没有 AI 讲解的卡片要重新查一次词典（PRD §9.3），而那是个 hook。
 */
function VocabDetail({ entry }: { entry: VocabEntry }) {
  const dict = useDictLookup(entry.card)
  return (
    <div className="vocab-detail" data-testid="vocab-detail">
      <CardBody card={entry.card} dict={dict} />
    </div>
  )
}
