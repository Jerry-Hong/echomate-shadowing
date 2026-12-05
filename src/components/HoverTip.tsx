import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/**
 * 悬停提示（v2-M2 为视频库写的，v2-M3 抽出来给学习计时器复用）。
 *
 * **刻意不用原生 `title`**：原生 tooltip 的延迟由系统决定（实测 1~2 秒），
 * 网页改不了；而且一个元素同时有 `title` 和自定义提示时，会一前一后
 * 叠出来两层。
 *
 * 抽成 hook 而不是复制一份：两处的延迟、定位、portal、清理逻辑一模一样，
 * 复制出去迟早变成"视频库的提示 300ms、计时器的提示 500ms"这种
 * 谁都说不清为什么的差别。
 */

/**
 * 鼠标停多久才弹。
 *
 * 300ms 是"停下来想看"和"路过"的分界：再短会在扫视列表时一路闪，
 * 再长就又回到原生 `title` 那种"等半天才出来"的体验——那正是换掉它的原因。
 */
export const HOVER_TIP_DELAY_MS = 300

interface TipState {
  text: string
  /** 视口坐标。提示框用 position: fixed + portal 画在触发元素外面，见下面的注释 */
  x: number
  y: number
}

export interface HoverTipOptions {
  /** 提示框的 data-testid。两处各有自己的名字，E2E 才分得清 */
  testId: string
  /**
   * 只在文字**真的被截断**时才弹（视频库要的）。
   *
   * 没截断的话提示框里是用户正在读的同一行字，什么信息都没多给，
   * 却把下面两三行挡住了。
   *
   * 计时器那边不开这个：它的提示是"点击设置今日目标"——
   * 一句**正文里没有**的话，截没截断都该说。
   */
  onlyWhenTruncated?: boolean
}

export interface HoverTip {
  /** 挂在触发元素上：onMouseEnter / onFocus 调它 */
  show(el: HTMLElement, text: string): void
  /** onMouseLeave / onBlur / 点下去之后调它 */
  hide(): void
  /** 渲染出来的提示框（没在显示时是 null）。放在组件 JSX 的任意位置 */
  node: React.ReactNode
}

export function useHoverTip({ testId, onlyWhenTruncated = false }: HoverTipOptions): HoverTip {
  const [tip, setTip] = useState<TipState | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const hide = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    setTip(null)
  }, [])

  // 组件没了定时器还活着的话，setState 会落到一个已卸载的组件上
  useEffect(() => hide, [hide])

  const show = useCallback(
    (el: HTMLElement, text: string) => {
      /**
       * 截断判断放在 hover 这一刻**现量**，不在渲染时算——
       * 字体是异步加载的，渲染时量到的宽度可能还是回退字体的。
       */
      if (onlyWhenTruncated && el.scrollWidth <= el.clientWidth) return

      const rect = el.getBoundingClientRect()
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        setTip({ text, x: rect.left, y: rect.bottom + 6 })
      }, HOVER_TIP_DELAY_MS)
    },
    [onlyWhenTruncated],
  )

  /**
   * **portal 到 body**，不画在触发元素里面：
   * 视频库的 `.library` 是个 `overflow-y: auto` 的滚动容器，画在里面的东西
   * 一旦超出它的宽度就被裁掉——而提示框存在的理由正是"比它宽"。
   * 计时器那边同理，`.tabs` 有 `overflow` 之外还有 z-index 的层级问题。
   * portal + position: fixed 之后它可以盖在任何东西上面。
   */
  const node =
    tip &&
    createPortal(
      <div
        className="hover-tip"
        data-testid={testId}
        role="tooltip"
        style={{ left: tip.x, top: tip.y }}
      >
        {tip.text}
      </div>,
      document.body,
    )

  return { show, hide, node }
}
