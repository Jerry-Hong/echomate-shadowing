import { useCheckinStore } from '../store/checkin'
import { CheckinPanel } from './CheckinPanel'

/**
 * 日历图标。**内联 SVG**（TDD §9.0 决定 7）：📅 在各系统长得不一样，字形里又没有日历。
 *
 * ⚠️ 这是 echomate-design 规范"图标只用字形"的**例外**（Xixi 2026-12-02 定，
 * 先例是今日目标的进度环 ProgressRing；规范的 Iconography 一节已补上这条）：
 * 单色、`currentColor` 描边、14px、线宽 1.5，不引图标库。
 *
 * `margin: -1px 0`（见 index.css 的 .checkin-btn svg）：14px 的图标比 11px 字的行高高一点，
 * 不收这 2px 的话「打卡」会比旁边的「设置」高出一截。
 */
function CalendarIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1.75" y="2.75" width="10.5" height="9.5" rx="1.5" />
      <path d="M1.75 6h10.5M4.75 1.25v2.75M9.25 1.25v2.75" />
    </svg>
  )
}

/**
 * 顶栏「打卡」（v2.1-M6-2，TDD §9.1）。在 `<StudyTimer />` 之后、分隔线之前：
 * 右槽最左边仍是计时器，study.spec 那几条几何断言照样有效。
 *
 * 样子沿用旁边「设置」的 `.badge`（次要按钮），打开时描边变强调色。
 * 浮层挂在这一层里面：absolute 定位以它为参照，"点外面关闭"也靠这层父子关系
 * 区分"点在按钮上"和"点在别处"（同 StudyTimer 挂目标浮层）。
 */
export function CheckinButton() {
  const open = useCheckinStore((s) => s.open)
  const toggle = useCheckinStore((s) => s.toggle)
  const close = useCheckinStore((s) => s.close)

  return (
    <div className="checkin">
      <button
        type="button"
        className="badge checkin-btn"
        data-testid="checkin-open"
        data-open={open}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
        title="看看最近 30 天学了多久"
      >
        <CalendarIcon />
        打卡
      </button>
      {open && <CheckinPanel onClose={close} />}
    </div>
  )
}
