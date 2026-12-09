/**
 * 滑动开关（v2.2，组件规范「开关」）：只用于开 / 关两态，全应用同一种长相。
 *
 * 是一个真 `<button role="switch">`：键盘能 Tab 到、空格 / 回车能拨，读屏念成"开关"。
 * 旁边那行"开着会发生什么"的说明由调用方写（设置页每一行本来就有标题和说明），
 * 所以这里不带文字，用 `labelledBy` 指回那一行的标题。
 */
export function Switch({
  testId,
  on,
  disabled,
  labelledBy,
  onToggle,
}: {
  testId: string
  on: boolean
  disabled?: boolean
  labelledBy: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className="slide-switch"
      data-testid={testId}
      data-on={on}
      role="switch"
      aria-checked={on}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="slide-switch-knob" aria-hidden="true" />
    </button>
  )
}
