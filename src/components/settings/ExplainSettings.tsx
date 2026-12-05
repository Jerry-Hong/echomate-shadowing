import { useEffect, useState } from 'react'

/**
 * AI 解词记录（v2.1-M3-5，TDD §6.5 / §6.8）。
 *
 * ## 为什么要有「清除」这颗按钮
 *
 * 讲解是**按词缓存**的（`ai_explains`，§6.4）：同一个词第二次查不花钱。
 * 好处是省钱，代价是用户失去了"重新来一篇"的掌控感——而讲解是花钱生成的，
 * 这件事必须有一个出口。单个词的出口是卡片上的「重新解词」，
 * 整体的出口就是这一组。
 *
 * ## ⚠️⚠️ 文案必须说清"不动生词本"
 *
 * 讲解在收藏时是**拷**进 `vocab_items.card_json` 的一份快照（`SavedExplain`），
 * 不是指向缓存表的引用。所以清缓存**不会**动生词本——但用户不知道这件事，
 * 而他要赌的是自己攒了几个月、花过钱的生词本。不写明白的后果不是数据丢了，
 * 是**没人敢点**，于是这个出口等于不存在。
 *
 * ## 二次确认用就地两步，不用系统弹窗
 *
 * `window.confirm` / 原生 dialog 会阻塞整个渲染进程，e2e 里一旦弹出来
 * 后面所有操作都收不到。沿用录音那一组的就地确认（见 RecordSettings）：
 * 同一套交互，用户认得。
 */
export function ExplainSettings() {
  const [count, setCount] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 刚清掉几条。清完要如实说一句，否则按钮点下去界面毫无反应 */
  const [cleared, setCleared] = useState<number | null>(null)

  const load = () => {
    void window.api.countExplains().then(setCount)
  }

  // 只读、不写（同 RecordSettings 第 1 条）
  useEffect(load, [])

  const clear = async () => {
    setBusy(true)
    try {
      const res = await window.api.clearExplains()
      setCleared(res.cleared)
      /*
        ⚠️ 清完**重新读一次条数**，不是本地把它设成 0。
        本地设 0 的话，"清除其实一行都没删"这个缺陷在界面上看不出来——
        数字照样变成 0（这就是阳性对照要盯的那一处，v2 §11a）。
      */
      load()
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <section className="settings-group" data-testid="explain-settings" data-count={count ?? ''}>
      <h3>AI 解词记录</h3>

      <p className="muted hint" data-testid="explain-cache-hint">
        {/*
          ⚠️ 整句中文不许跨行写（和 RecordSettings 里那条注释同一回事）：
          JSX 里**文本节点中间**的换行会渲染成一个半角空格，而 toContainText
          会归一化空白、断言抓不到——改这几句之后要截图自己看
          （记忆点：界面文案的缺陷断言抓不到）。
        */}
        同一个词第二次解词<strong>不再花钱</strong>，讲解会存在本机。想让 AI 重新讲一遍，可以在卡片上点「重新解词」，或者在这里把全部记录清掉。
      </p>

      <div className="row" data-testid="explain-cache-usage">
        <span className="knob-label">已缓存</span>
        <span>{count === null ? '读取中…' : `${count} 条讲解`}</span>
        <button
          type="button"
          className="badge danger"
          data-testid="explain-clear"
          disabled={busy || count === null || count === 0}
          onClick={() => setConfirming(true)}
        >
          清除全部 AI 解词记录
        </button>
      </div>

      {confirming && (
        <div
          className="confirm inline"
          data-testid="explain-confirm"
          role="dialog"
          aria-modal="true"
        >
          <p data-testid="explain-confirm-text">
            清除全部 {count} 条讲解缓存？之后再查这些词会<strong>重新花钱生成</strong>。
          </p>
          {/*
            ⚠️⚠️ 这一句是这一组里最要紧的一行字（见文件头）。
            用户赌的是自己的生词本，而答案是"一个字都不会动"——说清楚他才敢点。
          */}
          <p className="muted hint" data-testid="explain-confirm-vocab-safe">
            生词本不受影响：已经收藏的词，讲解是收藏时单独存下来的一份，<strong>不会被清掉</strong>。
          </p>
          <span className="row">
            <button
              type="button"
              className="badge"
              data-testid="explain-confirm-cancel"
              onClick={() => setConfirming(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="badge danger"
              data-testid="explain-confirm-ok"
              disabled={busy}
              onClick={() => void clear()}
            >
              清除
            </button>
          </span>
        </div>
      )}

      {cleared !== null && !confirming && (
        <p className="ok-line" data-testid="explain-cleared" role="status">
          已清除 {cleared} 条讲解缓存，生词本里的讲解没有变动。
        </p>
      )}
    </section>
  )
}
