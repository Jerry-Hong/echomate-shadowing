import { formatTime } from '@shared/youtube'
import { useStudyStore } from '../store/study'

/**
 * 到点提醒（v2-M3 §5.1）。
 *
 * **只提醒**：不停播放、不停计时。这个组件连那两件事的入口都没有，
 * 所以"提醒把视频停了"在结构上就不可能发生。
 *
 * 不用系统通知：计时的时候用户就在应用里，应用内一条提示条看得见、
 * 不用授权、也不会在用户已经看着屏幕时再弹一个系统气泡。
 *
 * 位置在 tab 栏**下面**，正文**上面**——横在那儿、不压字幕（§5.1）。
 */
export function StudyReminder() {
  const reminding = useStudyStore((s) => s.reminding)
  const goalMs = useStudyStore((s) => s.goalMs)
  const todayMs = useStudyStore((s) => s.todayMs)
  const dismiss = useStudyStore((s) => s.dismissReminder)

  if (!reminding) return null

  return (
    <div className="study-reminder notice" data-testid="study-reminder" role="status">
      {/* 绿色 ✓：这条是好消息（目标完成了），和录音已满那条的警示色区分开 */}
      <span className="notice-lead good" aria-hidden="true">
        ✓
      </span>
      <span data-testid="study-reminder-text">
        今天的学习目标 {Math.round(goalMs / 60_000)} 分钟已经完成了（已学 {formatTime(todayMs)}）。
        计时还在走，想继续就继续。
      </span>
      <button
        type="button"
        className="badge toggle"
        data-testid="study-reminder-close"
        onClick={dismiss}
        aria-label="关闭提醒"
      >
        知道了
      </button>
    </div>
  )
}
