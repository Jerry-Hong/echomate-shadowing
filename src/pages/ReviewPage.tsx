import { useEffect, useRef, useState } from 'react'
import { GRADE_LABEL, PACE_LABEL, REVIEW_GRADES } from '@shared/review'
import type { ReviewGrade } from '@shared/types'
import { CardBody } from '../components/CardBody'
import { isKeyboardFocused } from '../hooks/focusModality'
import { useDictLookup } from '../hooks/useDictLookup'
import { useUiStore } from '../store/ui'
import { useVocabStore } from '../store/vocab'

/**
 * 复习页（TDD §7.5）：按 SM-2 排程推今天到期的词条，评分后推进下一次。
 *
 * 一次只显示一条。列表式的"今天要复习 30 条"看着就让人不想开始，
 * 而且同屏能看到答案的话，"想得起来吗"这件事根本没被测到。
 * 所以先只给提示（词条本身 / 原句），点「看答案」才展开卡片，再评分。
 *
 * 全程能只用键盘：空格看答案，1 / 2 / 3 评分，键位直接写在按钮上。
 *
 * @param onJump 切回播放页（「回到这个词出现的那一句」）。标签页的状态在 App 手里。
 */
export function ReviewPage({ onJump }: { onJump?: () => void }) {
  const status = useVocabStore((s) => s.status)
  const due = useVocabStore((s) => s.due)
  const summary = useVocabStore((s) => s.summary)
  const config = useVocabStore((s) => s.config)
  const load = useVocabStore((s) => s.load)
  const grade = useVocabStore((s) => s.grade)
  const requestJump = useVocabStore((s) => s.requestJump)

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

  /*
    键盘监听只挂一次，靠 ref 读最新的状态。
    每次 revealed / current 变了就拆了重挂的话，两次之间有一小段没人接键。
  */
  const keys = useRef({ revealed, hasCard: !!current, answer })
  keys.current = { revealed, hasCard: !!current, answer }

  /*
    快捷键：空格看答案，1 / 2 / 3 评分。

    ⚠️ **挂在捕获阶段，而且空格一律拦下来**（哪怕这会儿没有答案可翻）。
    播放页切走时只是隐藏、没有卸载，它在 window 上也听着空格（见 PlayPage）——
    不拦的话，在这里按一下空格，背后的视频就开始播了，而且人在复习页上根本看不见。
    捕获阶段先于它那个冒泡阶段的监听，stopPropagation 之后它收不到。

    这个组件只在复习页选中时挂载，所以"只在复习页生效"是结构上保证的。
  */
  useEffect(() => {
    /** 这次按下的空格已经当「看答案」用掉了，松键时别再触发焦点所在的按钮 */
    let swallowSpaceUp = false
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      /*
        设置浮层盖在这一页上面时整个让路：焦点在浮层的按钮上按空格 / 数字键，
        不该翻开底下的答案、更不该给它评分。
      */
      if (useUiStore.getState().settingsOpen) return
      // 「今日已练」浮层（连同清零确认）同理：在它的按钮上按空格是按那个按钮，按数字不该隔着它评分
      if (document.querySelector('[data-testid="today-panel"]')) return
      // 在输入框里打字时不抢键
      const el = document.activeElement
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      )
        return

      const k = keys.current
      if (e.code === 'Space') {
        e.stopPropagation()
        /*
          答案还盖着：空格就是「看答案」，哪怕焦点留在某个**鼠标点过**的按钮上。
          最常见的情形是刚点了顶栏的「复习」进来，焦点还留在那个标签上——
          这时候按空格没反应的话，按钮上写的那个键位就是假的。
          （按钮的"空格 = 点击"发生在松键时，所以松键那一下也要吃掉，见 onKeyUp。）

          用 Tab 走到某个按钮上再按空格则是在按那个按钮（「设置」「今日已练」…），
          照常让它按下去——怎么分辨见 hooks/focusModality.ts。

          答案已经翻开：空格没有自己的含义，焦点在按钮上就让它照常按下去——
          用 Tab 走到「忘了」再按空格的人，要的就是「忘了」。
        */
        const onButton = el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement
        if (onButton && isKeyboardFocused(el)) return
        if (k.hasCard && !k.revealed) {
          e.preventDefault()
          swallowSpaceUp = true
          if (!e.repeat) setRevealed(true)
        } else if (!onButton) {
          // 不让空格把页面往下滚一屏
          e.preventDefault()
        }
        return
      }

      // 没翻开答案就不能评分，键盘和鼠标是同一条规矩
      const g = REVIEW_GRADES[Number(e.key) - 1]
      if (!g || !k.hasCard || !k.revealed || e.repeat) return
      e.preventDefault()
      e.stopPropagation()
      void k.answer(g)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !swallowSpaceUp) return
      swallowSpaceUp = false
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onKeyUp, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onKeyUp, true)
    }
  }, [])

  /** 跳回这条词条来源视频的那一句（和生词本里的「回到原句」同一条路） */
  const jump = () => {
    const videoId = current?.entry.card.videoId
    if (!current || !videoId) return
    requestJump({ videoId, needle: current.entry.term })
    onJump?.()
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
        {/* 一行字，不是三个胶囊；testid 留在各自那半句上 */}
        <span className="page-summary" data-testid="review-status">
          <span data-testid="review-remaining">还剩 {due.length} 条</span>
          {' · '}
          <span data-testid="review-pace">节奏：{PACE_LABEL[config.pace]}</span>
        </span>
      </header>

      {status === 'ready' && !current && (
        <p className="placeholder" data-testid="review-done">
          {summary.total === 0
            ? '生词本是空的。去播放页划词、收藏几个，明天就有得复习了。'
            : '今天的复习都做完了，明天再来。'}
        </p>
      )}

      {current && (
        <article
          className="review-card"
          data-testid="review-card"
          data-term={current.entry.term}
          data-revealed={revealed}
        >
          <p className="review-prompt" data-testid="review-prompt">
            {current.entry.term}
          </p>

          {/* 原句是提示，不是答案：它帮你回忆，但不直接给出释义 */}
          {current.entry.card.context && current.entry.kind !== 'sentence' && (
            <p className="review-context" data-testid="review-context">
              {current.entry.card.context}
            </p>
          )}

          {/*
            不显示"下次到期"——队列里的每一条按定义都是「已到期」，
            写出来只是一句永远成立的废话。有用的是这条以前掌握得怎么样。
          */}
          <p className="review-meta" data-testid="review-meta">
            {current.state.repetitions === 0
              ? '还没复习过'
              : `复习过 ${current.state.repetitions} 次`}
            {current.state.lapses > 0 && ` · 忘过 ${current.state.lapses} 次`}
          </p>

          {!revealed ? (
            <button
              type="button"
              className="btn-primary review-reveal"
              data-testid="review-reveal"
              onClick={() => setRevealed(true)}
            >
              看答案 <kbd className="keycap">Space</kbd>
            </button>
          ) : (
            <div className="review-back">
              <div data-testid="review-answer">
                <CardBody card={current.entry.card} dict={dict} />
              </div>

              {/*
                评分只在翻开答案之后出现。
                没看答案就能评分的话，"认识"这一档就变成了"我猜我认识"，
                排程会建立在一堆没被验证过的自我感觉上。
              */}
              <p className="review-ask" id="review-ask">
                记得怎么样？
              </p>
              <footer
                className="review-grades"
                data-testid="review-grades"
                role="group"
                aria-labelledby="review-ask"
              >
                {REVIEW_GRADES.map((g, i) => (
                  <button
                    key={g}
                    type="button"
                    className={`btn-secondary grade-${g}`}
                    data-testid={`review-grade-${g}`}
                    disabled={busy}
                    onClick={() => void answer(g)}
                  >
                    {GRADE_LABEL[g]} <kbd className="keycap">{i + 1}</kbd>
                  </button>
                ))}
              </footer>
            </div>
          )}
        </article>
      )}

      {current?.entry.card.videoId && (
        <button type="button" className="link-btn review-jump" data-testid="review-jump" onClick={jump}>
          回到这个词出现的那一句
        </button>
      )}

      {/* 报头那一行放不下的两个数。没有词的时候上面那句空状态已经说清楚了 */}
      {summary.total > 0 && (
        <p className="review-summary" data-testid="review-summary">
          生词本 {summary.total} 条 · 没复习过 {summary.fresh} 条
        </p>
      )}
    </section>
  )
}
