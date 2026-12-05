import { useEffect, useRef } from 'react'
import { STUDY_GOAL_OPTIONS_MIN } from '@shared/study-config'
import { useStudyStore } from '../store/study'

/**
 * 今日目标的小弹层（v2-M3 §5.3）。
 *
 * 为什么在计时器旁边而不是设置页：目标是**每天都可能改**的东西
 * （今天只有 20 分钟 / 今天想练一小时），和进度放在一处才顺手；
 * 设置页里全是"配一次就不碰"的项（LLM、断句、VAD、复习节奏）。
 *
 * 只给档位、不做自由输入（§5.4）。点外面或按 Esc 关闭。
 */
export function StudyGoalPopover({ onClose }: { onClose: () => void }) {
  const goalMs = useStudyStore((s) => s.goalMs)
  const setGoal = useStudyStore((s) => s.setGoal)
  const goalError = useStudyStore((s) => s.goalError)
  const ref = useRef<HTMLDivElement>(null)

  /**
   * 点外面关 + Esc 关。
   *
   * ⚠️ 用 `mousedown` 而不是 `click`：点"目标"按钮本身时，
   * click 会在按钮的 onClick 之后冒泡到 document，于是弹层
   * 刚被打开又被这一下关掉——看起来就是"点了没反应"。
   * mousedown 发生在 onClick 之前，配合下面那个 contains 判断就不会误关。
   *
   * ⚠️ 两个监听都挂在 document 上、而且在**捕获阶段之外**：
   * 挂 window 也行，但 Esc 那一条必须和 PlayPage 的空格键处理错开——
   * 那边只认 Space，这里只认 Escape，互不相干。
   */
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = ref.current
      if (!el) return
      const target = e.target as Node | null
      // 点在弹层里、或者点在那个开关按钮上，都不关
      if (target && (el.contains(target) || el.parentElement?.contains(target))) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }

    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const pick = async (ms: number) => {
    await setGoal(ms)
    // 存失败就把弹层留着，让用户看见那行错误、能再点一次。
    // 关掉的话"没存上"这件事就只剩一个默默没变的数字
    if (!useStudyStore.getState().goalError) onClose()
  }

  return (
    <div className="study-goal-pop" data-testid="study-goal-pop" ref={ref} role="dialog" aria-label="今日目标">
      <p className="study-goal-head">今日目标</p>

      {STUDY_GOAL_OPTIONS_MIN.map((min) => (
        <button
          key={min}
          type="button"
          className={`badge toggle ${goalMs === min * 60_000 ? 'on' : ''}`}
          data-testid={`study-goal-${min}`}
          data-on={goalMs === min * 60_000}
          onClick={() => void pick(min * 60_000)}
        >
          {min} 分钟
        </button>
      ))}

      <button
        type="button"
        className={`badge toggle ${goalMs === 0 ? 'on' : ''}`}
        data-testid="study-goal-none"
        data-on={goalMs === 0}
        onClick={() => void pick(0)}
      >
        不设目标
      </button>

      {goalError && (
        <p className="alert study-goal-error" data-testid="study-goal-error" role="alert">
          {goalError}
        </p>
      )}
    </div>
  )
}
