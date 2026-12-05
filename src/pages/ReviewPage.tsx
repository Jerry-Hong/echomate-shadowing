import { useEffect, useState } from 'react'
import { GRADE_LABEL, REVIEW_GRADES } from '@shared/review'
import type { ReviewGrade } from '@shared/types'
import { CardBody } from '../components/CardBody'
import { useDictLookup } from '../hooks/useDictLookup'
import { useVocabStore } from '../store/vocab'

/**
 * 复习页（TDD §7.5）：按 SM-2 排程推今天到期的词条，评分后推进下一次。
 *
 * 一次只显示一条。列表式的"今天要复习 30 条"看着就让人不想开始，
 * 而且同屏能看到答案的话，"想得起来吗"这件事根本没被测到。
 * 所以先只给提示（词条本身 / 原句），点「看答案」才展开卡片，再评分。
 */
export function ReviewPage() {
  const status = useVocabStore((s) => s.status)
  const due = useVocabStore((s) => s.due)
  const summary = useVocabStore((s) => s.summary)
  const config = useVocabStore((s) => s.config)
  const load = useVocabStore((s) => s.load)
  const grade = useVocabStore((s) => s.grade)

  /** 答案是不是已经翻开了。换一条时必须归位，否则下一条一上来就是揭晓状态 */
  const [revealed, setRevealed] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void load()
  }, [load])

  const current = due[0]

  /*
    没有 AI 讲解的卡片，复习时显示词典内容（PRD §9.3）。
    词典内容不存在卡片里，所以在这儿重新查一次 —— 离线、微秒级，
    复习照样能离线、能快（见 useDictLookup 的注释）。
  */
  const dict = useDictLookup(current?.entry.card)

  // 队列换人（或空了）就把答案盖回去
  useEffect(() => {
    setRevealed(false)
  }, [current?.entry.id])

  const answer = async (g: ReviewGrade) => {
    if (!current || busy) return
    setBusy(true)
    try {
      await grade(current.entry.id, g)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="page review-page"
      data-testid="review-page"
      data-status={status}
      data-ready={status === 'ready'}
      data-remaining={due.length}
    >
      <header className="page-head">
        <h1>复习</h1>
        <span className="badge" data-testid="review-remaining">
          还剩 {due.length} 条
        </span>
        <span className="badge muted" data-testid="review-summary">
          生词本 {summary.total} 条 · 没复习过 {summary.fresh} 条
        </span>
        <span className="badge muted" data-testid="review-pace">
          节奏：{config.pace === 'auto' ? '按记忆曲线' : config.pace === 'intensive' ? '加强' : '轻松'}
        </span>
      </header>

      {status === 'ready' && !current && (
        <p className="placeholder" data-testid="review-done">
          {summary.total === 0
            ? '生词本是空的。去播放页划词、收藏几个，明天就有得复习了。'
            : '今天的复习都做完了 🎉 明天再来。'}
        </p>
      )}

      {current && (
        <article className="review-card" data-testid="review-card" data-term={current.entry.term}>
          <p className="review-prompt" data-testid="review-prompt">
            {current.entry.term}
          </p>

          {/* 原句是提示，不是答案：它帮你回忆，但不直接给出释义 */}
          {current.entry.card.context && current.entry.kind !== 'sentence' && (
            <p className="muted context" data-testid="review-context">
              出现在：{current.entry.card.context}
            </p>
          )}

          {/*
            不显示"下次到期"——队列里的每一条按定义都是「已到期」，
            写出来只是一句永远成立的废话。有用的是这条以前掌握得怎么样。
          */}
          <p className="muted review-meta" data-testid="review-meta">
            {current.state.repetitions === 0
              ? '还没复习过'
              : `复习过 ${current.state.repetitions} 次`}
            {current.state.lapses > 0 && ` · 忘过 ${current.state.lapses} 次`}
          </p>

          {!revealed ? (
            <button
              type="button"
              className="reveal"
              data-testid="review-reveal"
              onClick={() => setRevealed(true)}
            >
              看答案
            </button>
          ) : (
            <>
              <div data-testid="review-answer">
                <CardBody card={current.entry.card} dict={dict} />
              </div>

              {/*
                评分只在翻开答案之后出现。
                没看答案就能评分的话，"记得"这一档就变成了"我猜我记得"，
                排程会建立在一堆没被验证过的自我感觉上。
              */}
              <footer className="review-grades" data-testid="review-grades">
                {REVIEW_GRADES.map((g) => (
                  <button
                    key={g}
                    type="button"
                    className={`grade grade-${g}`}
                    data-testid={`review-grade-${g}`}
                    disabled={busy}
                    onClick={() => void answer(g)}
                  >
                    {GRADE_LABEL[g]}
                  </button>
                ))}
              </footer>
            </>
          )}
        </article>
      )}
    </section>
  )
}
