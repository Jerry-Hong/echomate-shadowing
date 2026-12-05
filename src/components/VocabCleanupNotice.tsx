import { useEffect, useRef, useState } from 'react'
import type { VocabCleanupMode, VocabCountView } from '@shared/types'
import { CLEANUP_KEEP_RECENT, MASTERED_INTERVAL_DAYS } from '@shared/vocab-cleanup'
import { useLookupStore } from '../store/lookup'
import { useVocabStore } from '../store/vocab'

type DeleteMode = Exclude<VocabCleanupMode, 'later'>

/**
 * `data-state` 的取值。`checking` / `none` 时整块 `hidden`，不占位。
 *
 * ⚠️ 用例断言"没有提示"之前要先等它**离开 `checking`**：条数是异步取的，
 * 不等的话"还没取回来"和"取回来了、不该提示"在屏幕上一模一样，断言是空的。
 */
type Phase = 'checking' | 'none' | 'prompt' | 'confirm' | 'done'

/** 1,100 → "1,100"。固定 en-US：千分位用逗号，不随系统语言变成别的分隔符 */
const fmt = (n: number) => n.toLocaleString('en-US')

/** 三种删除各自对应 `wouldRemove` 里哪一格。预估和真删在主进程是同一句 WHERE（services/vocab.ts 的 TARGET） */
function wouldRemoveOf(view: VocabCountView, mode: DeleteMode): number {
  if (mode === 'keep-recent') return view.wouldRemove.keepRecent
  if (mode === 'mastered') return view.wouldRemove.mastered
  return view.wouldRemove.all
}

/**
 * 生词本 1,000 条清理提示（v2.1-M5-4，TDD §8.2）。挂在查词卡片标题行下面。
 *
 * ## 为什么在查词弹窗里
 *
 * 那正是用户又要往生词本里加一条的时刻（§8.2）。每次弹窗**打开**时查一次条数：
 * `LookupCard` 关着时返回 null，所以这个组件每开一次弹窗就重新挂载一次；
 * 弹窗开着换个词不重查——"下一次查词弹窗"说的就是这个粒度。
 *
 * ## 不挡查词结果
 *
 * 它在排版流里，不是浮层；条数异步取，词典块照常先出来。**取条数出错就不提示**，
 * 只记一条警告——提示坏了不许把查词带下去（和 §5.3e ⑤ 词典 / AI 分家同一个道理）。
 *
 * ## 规矩（2026-11-28 / 11-30 Xixi 定）
 *
 * - 三种清除都**二次确认**「将删除 N 条，不可恢复、不做备份」。N 是**点下去那一刻重新取的**，
 *   不用弹窗打开时那份：弹窗开着时用户可能刚收藏了一张，N 已经变了。
 * - 「稍后再说」不删东西，**不弹确认**，直接记下条数（`vocab:cleanup('later')`）。
 * - 某种清理会删 0 条（实际上只有「清除已掌握的」会这样）：按钮**禁用 + 灰字说明**，
 *   禁用要看得出来（BACKLOG #62，样式见 index.css 的 `.vocab-cleanup`），代码里也再拦一道。
 * - 确认框就地展开（`.confirm.inline`），不用整页遮罩：遮罩会把查词结果挡住。
 *   焦点默认落在「取消」上，回车按下去是取消、不是删除（和视频库 / 录音那两个确认同一条规矩）。
 * - 清完之后复习角标、生词本跟着刷新（store 的 `cleanup` 里做），收藏按钮复位（`forgetSaved`）。
 */
export function VocabCleanupNotice() {
  const countForCleanup = useVocabStore((s) => s.countForCleanup)
  const cleanup = useVocabStore((s) => s.cleanup)
  const forgetSaved = useLookupStore((s) => s.forgetSaved)

  const [phase, setPhase] = useState<Phase>('checking')
  const [view, setView] = useState<VocabCountView | null>(null)
  const [confirm, setConfirm] = useState<{ mode: DeleteMode; n: number } | null>(null)
  const [result, setResult] = useState<{ removed: number; total: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let alive = true
    countForCleanup()
      .then((v) => {
        if (!alive) return
        setView(v)
        setPhase(v.shouldPrompt ? 'prompt' : 'none')
      })
      .catch((e: unknown) => {
        console.warn('[vocab-cleanup] 读生词本条数失败，这次不提示', e)
        if (alive) setPhase('none')
      })
    return () => {
      alive = false
    }
  }, [countForCleanup])

  useEffect(() => {
    if (phase === 'confirm') cancelRef.current?.focus()
  }, [phase])

  const ask = async (mode: DeleteMode) => {
    setBusy(true)
    setError(null)
    try {
      const fresh = await countForCleanup()
      setView(fresh)
      const n = wouldRemoveOf(fresh, mode)
      // 按钮禁用之外再拦一道：删 0 条的确认框没有意义，也说明界面和库对不上了
      if (n === 0) return
      setConfirm({ mode, n })
      setPhase('confirm')
    } catch {
      setError('读生词本条数失败，没有删除任何内容。')
    } finally {
      setBusy(false)
    }
  }

  const cancel = () => {
    setConfirm(null)
    setPhase('prompt')
  }

  const run = async () => {
    if (!confirm) return
    setBusy(true)
    setError(null)
    try {
      const res = await cleanup(confirm.mode)
      if (!res.ok) {
        setError(res.error.message)
        setConfirm(null)
        setPhase('prompt')
        return
      }
      forgetSaved()
      setResult({ removed: res.removed, total: res.total })
      setConfirm(null)
      setPhase('done')
    } finally {
      setBusy(false)
    }
  }

  const later = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await cleanup('later')
      if (res.ok) setPhase('none')
      else setError(res.error.message)
    } finally {
      setBusy(false)
    }
  }

  const hidden = phase === 'checking' || phase === 'none'
  const masteredNone = view !== null && view.wouldRemove.mastered === 0

  return (
    <section
      className="vocab-cleanup"
      data-testid="vocab-cleanup"
      data-state={phase}
      hidden={hidden}
      aria-label="生词本清理提示"
    >
      {(phase === 'prompt' || phase === 'confirm') && view && (
        <>
          <p data-testid="vocab-cleanup-text">
            生词本已有 {fmt(view.total)} 条，卡片已经积累比较多了，要清理一下吗？
          </p>
          <p className="vocab-cleanup-warning" data-testid="vocab-cleanup-warning">
            清除不可恢复、不做备份。
          </p>
        </>
      )}

      {phase === 'prompt' && (
        <>
          <div className="vocab-cleanup-actions">
            <button
              type="button"
              className="badge"
              data-testid="vocab-cleanup-keep-recent"
              disabled={busy || view?.wouldRemove.keepRecent === 0}
              onClick={() => void ask('keep-recent')}
            >
              只保留最近 {CLEANUP_KEEP_RECENT} 条
            </button>
            <button
              type="button"
              className="badge"
              data-testid="vocab-cleanup-mastered"
              disabled={busy || masteredNone}
              onClick={() => void ask('mastered')}
            >
              清除已掌握的（复习间隔超过 {MASTERED_INTERVAL_DAYS} 天）
            </button>
            <button
              type="button"
              className="badge danger"
              data-testid="vocab-cleanup-all"
              disabled={busy || view?.wouldRemove.all === 0}
              onClick={() => void ask('all')}
            >
              全部清除
            </button>
            <button
              type="button"
              className="badge"
              data-testid="vocab-cleanup-later"
              disabled={busy}
              onClick={() => void later()}
            >
              稍后再说
            </button>
          </div>
          {masteredNone && (
            <p className="muted" data-testid="vocab-cleanup-mastered-none">
              还没有复习间隔超过 {MASTERED_INTERVAL_DAYS} 天的卡。
            </p>
          )}
        </>
      )}

      {phase === 'confirm' && confirm && (
        <div className="confirm inline" data-testid="vocab-cleanup-confirm" role="alertdialog">
          <p data-testid="vocab-cleanup-confirm-text">
            将删除 {fmt(confirm.n)} 条，不可恢复、不做备份。
          </p>
          <div className="vocab-cleanup-actions">
            <button
              ref={cancelRef}
              type="button"
              className="badge"
              data-testid="vocab-cleanup-confirm-cancel"
              disabled={busy}
              onClick={cancel}
            >
              取消
            </button>
            <button
              type="button"
              className="badge danger"
              data-testid="vocab-cleanup-confirm-ok"
              disabled={busy}
              onClick={() => void run()}
            >
              确认删除
            </button>
          </div>
        </div>
      )}

      {phase === 'done' && result && (
        <div className="vocab-cleanup-actions">
          <p data-testid="vocab-cleanup-done">
            已删除 {fmt(result.removed)} 条，生词本还剩 {fmt(result.total)} 条。
          </p>
          <button
            type="button"
            className="badge"
            data-testid="vocab-cleanup-dismiss"
            onClick={() => setPhase('none')}
          >
            知道了
          </button>
        </div>
      )}

      {error && (
        <p className="vocab-cleanup-error" data-testid="vocab-cleanup-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
