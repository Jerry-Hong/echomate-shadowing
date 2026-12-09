import { useEffect, useRef } from 'react'
import { STUDY_GOAL_OPTIONS_MIN } from '@shared/study-config'
import { formatTime } from '@shared/youtube'
import { useStudyStore } from '../store/study'
import { CheckinPanel } from './CheckinPanel'
import { SegGroup } from './SegGroup'

/**
 * 今日目标的进度环。
 *
 * 用 SVG 的 stroke-dasharray 画，**不用 conic-gradient**：线头要是圆的
 * （`stroke-linecap: round`），而 conic-gradient 只能是齐口。
 * 从 12 点钟方向顺时针：SVG 的 0° 在 3 点钟，所以整个圆转 -90°。
 *
 * 达成之后环变绿、中间画一个 ✓——**这就是达成的全部反馈**（v2.2 去掉了全宽横幅）。
 */
function ProgressRing({ progress, reached }: { progress: number; reached: boolean }) {
  const SIZE = 44
  const WIDTH = 4
  const r = (SIZE - WIDTH) / 2
  const circumference = 2 * Math.PI * r

  return (
    <span className="study-ring" data-testid="study-ring" data-reached={reached} aria-hidden="true">
      <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
        <circle className="study-ring-track" cx={SIZE / 2} cy={SIZE / 2} r={r} strokeWidth={WIDTH} />
        <circle
          className="study-ring-fill"
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={r}
          strokeWidth={WIDTH}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - progress)}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
        />
      </svg>
      {/* 光看颜色变绿，余光里不够明确 */}
      {reached && <span className="study-ring-check">✓</span>}
    </span>
  )
}

/** 目标那半句：「目标 30 分钟 · 还差 12 分钟」/「目标 30 分钟 · 已达成」/「没设目标」 */
function goalLine(todayMs: number, goalMs: number): string {
  if (goalMs <= 0) return '没设目标'
  const goal = `目标 ${Math.round(goalMs / 60_000)} 分钟`
  if (todayMs >= goalMs) return `${goal} · 已达成`
  // 向上取整：还差 20 秒时说「还差 1 分钟」，不说「还差 0 分钟」
  return `${goal} · 还差 ${Math.ceil((goalMs - todayMs) / 60_000)} 分钟`
}

/**
 * 「今日已练」浮层（v2.2）。把原来分散在顶栏的三样东西收进一处：
 *
 *   ① 今天：时长、目标进度环、计时状态、「暂停 / 继续」；
 *   ② 今日目标的档位（每天都可能改，和进度放在一处才顺手）；
 *   ③ 近 30 天的打卡日历、累计、清零（CheckinPanel）。
 *
 * 「暂停 / 继续」是**次要按钮**：计时是开始跟读时自动走的，正常情况下不用碰它。
 * §5.1 明确不做重置（误点会清掉一天的记录）；要清走底下的「清零」，那里有二次确认。
 *
 * 点外面或按 Esc 关闭。清零的确认框开着时这样关掉 = 取消（打卡 store 的 `close` 里复位）。
 */
export function TodayPanel({ onClose }: { onClose: () => void }) {
  const running = useStudyStore((s) => s.timer.running)
  const todayMs = useStudyStore((s) => s.todayMs)
  const goalMs = useStudyStore((s) => s.goalMs)
  const start = useStudyStore((s) => s.start)
  const pause = useStudyStore((s) => s.pause)
  const setGoal = useStudyStore((s) => s.setGoal)
  const goalError = useStudyStore((s) => s.goalError)
  const ref = useRef<HTMLDivElement>(null)

  /**
   * 点外面关 + Esc 关。
   *
   * ⚠️ 用 `mousedown` 而不是 `click`：点「今日已练」按钮本身时，click 会在按钮的
   * onClick 之后冒泡到 document，于是浮层刚被打开又被这一下关掉——看起来就是
   * "点了没反应"。mousedown 发生在 onClick 之前，配合下面那个 contains 判断就不会误关。
   */
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = ref.current
      if (!el) return
      const target = e.target as Node | null
      // 点在浮层里、或者点在那个开关按钮上，都不关（按钮自己会 toggle）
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

  const hasGoal = goalMs > 0
  const reached = hasGoal && todayMs >= goalMs
  const progress = hasGoal ? Math.min(1, todayMs / goalMs) : 0

  return (
    <div className="today-pop" data-testid="today-panel" ref={ref} role="dialog" aria-label="今日已练">
      <section className="today-now">
        {/* 没设目标时不画环——没有"几分之几"可言 */}
        {hasGoal && <ProgressRing progress={progress} reached={reached} />}

        <div className="today-figures">
          <span className="today-time" data-testid="today-elapsed">
            {formatTime(todayMs)}
          </span>
          <span className="today-goal" data-testid="study-goal" data-reached={reached}>
            {goalLine(todayMs, goalMs)}
          </span>
        </div>

        {/*
          状态和按钮**分开**：按钮说的是"点我会怎样"，这一段说的是"现在是什么状态"。
          圆点 + 文字，不靠颜色单独表达。
        */}
        {running ? (
          <span className="today-state on" data-testid="study-state">
            <span className="today-dot" aria-hidden="true" />
            计时中
          </span>
        ) : (
          <span className="today-state" data-testid="study-paused">
            <span className="today-dot" aria-hidden="true" />
            已暂停
          </span>
        )}

        <button
          type="button"
          className="badge"
          data-testid="study-toggle"
          onClick={() => void (running ? pause() : start())}
          title={running ? '暂停计时（今天的累计不会清掉）' : '继续计时，记进今天的学习时长'}
        >
          {running ? '暂停' : '继续'}
        </button>
      </section>

      <p className="today-note">开始跟读时自动计时，暂停后再次播放会接着计。</p>

      <section className="today-goal-row">
        <span className="today-label" id="today-goal-label">
          今日目标
        </span>
        {/* 只给档位、不做自由输入（§5.4）。选完不关浮层：进度环当场跟着变，用户要看的就是它 */}
        <SegGroup
          label="今日目标"
          testId="study-goal-options"
          value={goalMs}
          onPick={(ms) => void setGoal(ms)}
          options={[
            ...STUDY_GOAL_OPTIONS_MIN.map((min) => ({
              value: min * 60_000,
              label: `${min} 分钟`,
              testId: `study-goal-${min}`,
            })),
            { value: 0, label: '不设', testId: 'study-goal-none' },
          ]}
        />
        {goalError && (
          <p className="today-error" data-testid="study-goal-error" role="alert">
            {goalError}
          </p>
        )}
      </section>

      <CheckinPanel />
    </div>
  )
}
