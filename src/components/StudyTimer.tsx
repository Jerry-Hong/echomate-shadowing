import { useCallback, useEffect, useState } from 'react'
import { formatTime } from '@shared/youtube'
import { useStudyStore } from '../store/study'
import { useHoverTip } from './HoverTip'
import { StudyGoalPopover } from './StudyGoalPopover'


/**
 * 今日目标的进度环（v2-M5，交接包 2-1）。
 *
 * 用 SVG 的 stroke-dasharray 画，**不用 conic-gradient**：设计稿要求线头
 * 是圆的（`stroke-linecap: round`），而 conic-gradient 做不出圆线头，
 * 只能是齐口。26px 这么小的环上，齐口和圆头一眼就能看出差别。
 *
 * 从 12 点钟方向顺时针：SVG 的 0° 在 3 点钟，所以整个圆转 -90°。
 */
function ProgressRing({ progress, reached }: { progress: number; reached: boolean }) {
  const SIZE = 26
  const WIDTH = 3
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
      {/* 达成之后环中间画一个勾——光看颜色变绿，余光里不够明确 */}
      {reached && <span className="study-ring-check">✓</span>}
    </span>
  )
}

/**
 * 学习计时器（v2-M3 §5.3，v2-M5 §7.1 第 3 条重做成三段）。
 *
 * 住在顶栏右侧，三个页面都看得见。**三段彼此独立**（交接包 2）：
 *
 *   ① 读数按钮   进度环 + 时间 + 目标，整段可点，点开今日目标浮层
 *   ② 状态文字   计时中（绿点 + 绿字）/ 已暂停（灰字）
 *   ③ 开始 / 暂停  **暂停时「开始学习」是主按钮**
 *
 * 为什么重做：M3 那一版太不显眼（Xixi 提的痛点）——一个小徽章按钮加一串
 * 灰数字钉在 tab 栏角上，开没开表全靠去看那个按钮上写的是什么。
 * 现在"走没走"由绿点和绿字说，"学了多少 / 还差多少"由环和数字说，
 * "该点什么"由第三段那个按钮说，三件事各有各的位置。
 *
 * §5.1 明确**不做重置**（误点会清掉一天的记录），也不显示"本次时长"。
 *
 * 时间格式复用 `formatTime`（`m:ss`，超过一小时自动变 `h:mm:ss`）：
 * 同一个格式化函数，不另写一份——两份迟早在边界上对不上。
 */
export function StudyTimer() {
  const running = useStudyStore((s) => s.timer.running)
  const todayMs = useStudyStore((s) => s.todayMs)
  const goalMs = useStudyStore((s) => s.goalMs)
  const load = useStudyStore((s) => s.load)
  const start = useStudyStore((s) => s.start)
  const pause = useStudyStore((s) => s.pause)
  const teardown = useStudyStore((s) => s.teardown)

  const [goalOpen, setGoalOpen] = useState(false)
  const closeGoal = useCallback(() => setGoalOpen(false), [])

  /**
   * 「点击设置今日目标」。复用视频库那套 300ms 的自定义提示
   * （同一个 hook，延迟和定位只有一个出处），**不用原生 `title`**——
   * 原生的延迟 1~2 秒且网页改不了，还会和自定义提示叠出两层。
   *
   * 这里**不开** onlyWhenTruncated：提示说的是"这段能点"，
   * 是一句正文里没有的话，截没截断都该说。
   */
  const tip = useHoverTip({ testId: 'study-tip' })

  // 今天累计要在第一帧之前就位，否则"已学 18 分钟"会先闪一下 0:00。
  // **只读，不开表**——开表只能由用户点（§5.1）
  useEffect(() => {
    void load()
  }, [load])

  // 页面卸载时拆掉 ticker，别留一个没人管的 interval 每秒跑
  useEffect(() => teardown, [teardown])

  /**
   * §5.2 的两条兜底：睡眠停表 + 唤醒转暂停、退出前补写。
   *
   * 主进程推过来（`powerMonitor` 和退出时机只有它知道），这里只负责
   * 转成 store 的动作，**写完回一声 `studyFlushed`**——主进程拦着退出
   * 在等它，等不到就按 300ms 超时放行。
   *
   * 挂在这个组件上而不是 App 上：计时器本来就是这一层的事，
   * 而它在 App 的 nav 里常驻，不会因为切 tab 被卸载。
   */
  useEffect(() => {
    const off = window.api.onStudyLifecycle((event) => {
      void (async () => {
        const s = useStudyStore.getState()
        if (event === 'suspend') await s.suspend()
        else if (event === 'resume') await s.resume()
        else await s.quit()

        /**
         * 三条都回话，不只 quit：主进程的 suspend 那一路也在等
         * （它要尽量赶在系统真的挂起之前把写库做完）。
         * resume 那一路不等，多回一声没有坏处。
         */
        window.api.studyFlushed()
      })()
    })
    return off
  }, [])

  const goalMin = Math.round(goalMs / 60_000)
  const hasGoal = goalMs > 0
  /**
   * 今天的目标达成了没有。
   *
   * 只是**换个样子**，不停表、不弹什么东西（§5.1：到点提醒也只是告知，
   * "计时还在走，想继续就继续"）。达成之后进度环变绿、中间画一个 ✓、
   * 目标那半句补上「已达成」。
   */
  const reached = hasGoal && todayMs >= goalMs
  const progress = hasGoal ? Math.min(1, todayMs / goalMs) : 0

  const toggleGoal = () => {
    // 点下去就把提示收掉：弹层会盖在它上面，两层叠着很脏
    tip.hide()
    setGoalOpen((v) => !v)
  }

  return (
    <div
      className="study-timer"
      data-testid="study-timer"
      data-running={running}
      // 精确值给 E2E 用：显示的那串是按秒取整的，拿它比毫秒会差最多一秒
      data-today-ms={todayMs}
      // 达成与否在界面上是"环变绿 + 多一个 ✓"，属性是它唯一的客观出口
      data-reached={reached}
    >
      {/*
        ① 读数按钮：进度环 + 时间 + 目标，**整段可点**，点开今日目标浮层。

        **是个真 `<button>`**，不是加了 onClick 的 `<span>`：
        键盘能 Tab 到、按 Enter / 空格能触发、读屏会念成"按钮"。
        换成 span 的话这三样一个都没有，而它是设目标的唯一入口。

        ⚠️ 为什么目标不是一个独立的「目标」按钮（2026-10-13 定）：
        加了那个按钮之后计时器从 227px 宽到 277px，"计时器不和 tab 标签
        相交"要求的最小窗口宽度从 715 推到 815——一个小控件把整个应用的
        最小宽度推高 85px。做成"数字那一段整体可点"之后才回得来。
      */}
      <button
        type="button"
        className="study-readout"
        data-testid="study-goal-open"
        data-open={goalOpen}
        data-has-goal={hasGoal}
        aria-haspopup="dialog"
        aria-expanded={goalOpen}
        onClick={toggleGoal}
        onMouseEnter={(e) => tip.show(e.currentTarget, '点击设置今日目标')}
        onMouseLeave={tip.hide}
        // 键盘走到这儿时也给，和鼠标一致；移开 / 失焦立刻收
        onFocus={(e) => tip.show(e.currentTarget, '点击设置今日目标')}
        onBlur={tip.hide}
      >
        {/* 没设目标时不画环——没有"几分之几"可言 */}
        {hasGoal && <ProgressRing progress={progress} reached={reached} />}

        {/*
          暂停时数字变灰。光靠按钮文字不够：用户的眼睛在数字上，
          而一个停住的数字和一个走得慢的数字看起来是一样的（§5.1）。
        */}
        <span className="study-elapsed" data-testid="study-elapsed" data-dim={!running}>
          {formatTime(todayMs)}
        </span>

        {hasGoal ? (
          <span className="study-goal" data-testid="study-goal" data-reached={reached}>
            / {goalMin} 分钟{reached ? ' 已达成' : ''}
          </span>
        ) : (
          /* 没设目标时用强调色提示这儿能设（Xixi 2026-10-13 要求） */
          <span className="study-goal-cta" data-testid="study-goal-cta">
            设目标
          </span>
        )}
      </button>

      {/*
        ② 状态文字。和按钮**分开**：按钮说的是"点我会怎样"，
        这一段说的是"现在是什么状态"。合成一个的话，
        「暂停」既像状态又像动作，用户得停下来想一下。
      */}
      {running ? (
        <span className="study-state on" data-testid="study-state">
          <span className="dot good" aria-hidden="true" />
          计时中
        </span>
      ) : (
        <span className="study-state" data-testid="study-paused">
          已暂停
        </span>
      )}

      {/*
        ③ 开始 / 暂停。**暂停时「开始学习」是主按钮**（交接包 2-3）：
        那时候整条顶栏里最该点的就是它。计时中则降为次要样式——
        正在走的时候没什么需要用户做的。
      */}
      <button
        type="button"
        className={`study-btn ${running ? '' : 'primary'}`}
        data-testid="study-toggle"
        data-primary={!running}
        onClick={() => void (running ? pause() : start())}
        title={running ? '暂停计时（今天的累计不会清掉）' : '开始计时，记进今天的学习时长'}
      >
        {running ? '暂停' : '开始学习'}
      </button>

      {/*
        弹层挂在计时器里面（而不是页面根上），这样 absolute 定位就以计时器
        为参照，不用去算屏幕坐标；StudyGoalPopover 里"点外面关闭"的那个判断
        也靠这层父子关系区分"点在触发器上"和"点在别处"。
      */}
      {goalOpen && <StudyGoalPopover onClose={closeGoal} />}

      {tip.node}
    </div>
  )
}
