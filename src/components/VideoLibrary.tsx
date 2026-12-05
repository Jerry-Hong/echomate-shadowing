import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatDate, formatTime } from '@shared/youtube'
import { useHoverTip } from './HoverTip'
import { selectedVocabCount, useVideosStore } from '../store/videos'
import { usePlayerStore } from '../store/player'

/**
 * 窗口宽度小于 1280 吗（v2-M5 §7.3）。
 *
 * 为什么不用 CSS media query 了事：窄窗口下视频库不只是"变窄"，
 * 点开时它会**浮在中列上面**、点外面收回去——那是状态，CSS 做不了。
 * 宽度判断和那个状态必须出自同一处，否则会出现"CSS 觉得该收、JS 觉得没收"。
 */
const WIDE_ENOUGH_PX = 1280

function useNarrowWindow(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < WIDE_ENOUGH_PX)
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < WIDE_ENOUGH_PX)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return narrow
}

/**
 * 视频库侧栏（v2-M2 §4A，v2-M5 §7.1 重做成三列里的左列）。
 * 列出所有缓存过的视频，点一个就从**本地库**加载。
 *
 * **只在播放页**（它就渲染在 PlayPage 里，切 tab 时整块 `hidden`）。
 *
 * ## 收起状态有两个来源，它们是分开的（§7.3）
 *
 * | | 从哪来 | 落库吗 | 展开时长什么样 |
 * |---|---|---|---|
 * | 手动收起 | 用户点「‹」 | **存** | 220px，正常占一列 |
 * | 自动收起 | 窗口 < 1280px | **不存** | 浮在中列上面，点外面收回去 |
 *
 * 合成一个值会出事：把窗口拖窄一次就等于替用户改掉了他的偏好，
 * 再拖宽回来视频库还是收着的，而他从没点过收起。
 *
 * @param onOpen 加载某个视频。**必须是 PlayPage 那个唯一的 openVideo**——
 *   跟读 / 麦克风的重置全靠它里面的 `load()`，另写一套迟早变成
 *   "从 URL 栏换视频好好的、从列表换就残留上一句的跟读状态"。
 * @param onCurrentRemoved 删掉的正好是正在播的那个。由 PlayPage 决定怎么回到
 *   "等待链接"（它才拿得到 URL 输入框那个 state）。
 */
export function VideoLibrary({
  onOpen,
  onCurrentRemoved,
}: {
  onOpen: (url: string) => void
  onCurrentRemoved: () => void
}) {
  const status = useVideosStore((s) => s.status)
  const items = useVideosStore((s) => s.items)
  const selected = useVideosStore((s) => s.selected)
  const confirming = useVideosStore((s) => s.confirming)
  const load = useVideosStore((s) => s.load)
  const toggle = useVideosStore((s) => s.toggle)
  const askRemove = useVideosStore((s) => s.askRemove)
  const cancelRemove = useVideosStore((s) => s.cancelRemove)
  const remove = useVideosStore((s) => s.remove)

  const collapsed = useVideosStore((s) => s.libraryCollapsed)
  const loadUi = useVideosStore((s) => s.loadUi)
  const setCollapsed = useVideosStore((s) => s.setLibraryCollapsed)

  const currentVideoId = usePlayerStore((s) => s.videoId)

  const cancelRef = useRef<HTMLButtonElement>(null)
  const asideRef = useRef<HTMLElement>(null)

  const narrow = useNarrowWindow()

  /**
   * 窄窗口下临时展开的那一下。**不落库**（§7.3）——它是"我现在想看一眼"，
   * 不是"我以后都要展开"。窗口一拖宽它就没用了，所以也不必清。
   */
  const [peeking, setPeeking] = useState(false)

  /** 现在是不是窄条。窄窗口恒收（除非正在临时展开），宽窗口听用户的 */
  const rail = narrow ? !peeking : collapsed
  /** 展开着、而且是浮在中列上面的那种 */
  const floating = narrow && peeking

  useEffect(() => {
    void loadUi()
  }, [loadUi])

  /**
   * 浮层状态下点外面就收回去。
   *
   * 用 mousedown 而不是 click：点在中列的按钮上时，先收浮层再让那个按钮
   * 照常响应；用 click 的话顺序反过来，用户会觉得"第一下只是关浮层"。
   * 删除确认框是 portal 到 body 的，不在 aside 里——所以它开着的时候
   * 不收浮层，否则点确认框等于把背后的视频库关掉。
   */
  useEffect(() => {
    if (!floating) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (asideRef.current?.contains(target)) return
      if ((target as HTMLElement).closest?.('[data-testid="library-confirm-backdrop"]')) return
      setPeeking(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [floating])

  /**
   * 完整标题的悬停提示。**只在标题真的被截断时才弹**（见 useHoverTip 的注释）。
   * 这套提示和学习计时器那个「点击设置今日目标」共用同一个 hook，
   * 延迟和定位只有一个出处。
   */
  const tip = useHoverTip({ testId: 'library-tip', onlyWhenTruncated: true })

  // app 启动就刷一次（§4A.3 的第一个时机）。另两个时机（加载完一个视频、
  // 删除之后）分别在 PlayPage 的 openVideo 和 store 的 remove 里。
  useEffect(() => {
    void load()
  }, [load])

  const vocabCount = selectedVocabCount(items, selected)

  const confirmRemove = async () => {
    const removed = await remove()
    // 删掉的正好是正在播的 → 停播、清页面、回到"等待链接"（§4A.1）
    if (currentVideoId && removed.includes(currentVideoId)) onCurrentRemoved()
  }

  // 弹窗一出来，焦点就落在「取消」上：回车这时按下去是取消，不是删除。
  // 默认焦点给「删除」的话，习惯性地回车一下就少了一堆字幕缓存。
  useEffect(() => {
    if (confirming) cancelRef.current?.focus()
  }, [confirming])

  // Esc = 取消。挂在 window 上而不是弹窗元素上：焦点可能被用户点到别处，
  // 挂在元素上的 onKeyDown 那时就收不到了，而 Esc 必须总是管用。
  useEffect(() => {
    if (!confirming) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelRemove()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming, cancelRemove])

  /**
   * 「‹」/「›」。宽窗口下改的是**存库**的那个值，窄窗口下只开关浮层。
   * 两种宽度下按钮长得一样、位置也一样，差别只在存不存。
   */
  const toggleCollapsed = () => {
    if (narrow) setPeeking((v) => !v)
    else void setCollapsed(!collapsed)
  }

  /**
   * 窄条状态下只剩一个「›」。
   *
   * ⚠️ 列表、删除按钮、确认框**整个不渲染**，不是用 CSS 藏起来——
   * 藏起来的话 48px 的窄条里仍然挂着一堆 data-testid，
   * E2E 的 `library-open` 会命中一个用户根本点不到的按钮。
   */
  if (rail) {
    return (
      <aside
        className="library rail"
        data-testid="video-library"
        data-collapsed="true"
        data-auto={narrow}
      >
        <button
          type="button"
          className="library-collapse"
          data-testid="library-expand"
          onClick={toggleCollapsed}
          title="展开视频库"
          aria-label="展开视频库"
          aria-expanded={false}
        >
          ›
        </button>
      </aside>
    )
  }

  return (
    <>
      {/*
        浮层状态下，留一条 48px 的空位撑住布局——否则浮层一开一关，
        中列会跟着左右跳 220px。
      */}
      {floating && <div className="library-gutter" data-testid="library-gutter" aria-hidden="true" />}

      <aside
        ref={asideRef}
        className={`library ${floating ? 'floating' : ''}`}
        data-testid="video-library"
        data-status={status}
        data-count={items.length}
        data-selected={selected.length}
        data-collapsed="false"
        data-floating={floating}
      >
        <header className="library-head">
          <h2>视频库</h2>
          <button
            type="button"
            className="badge danger"
            data-testid="library-remove"
            // 没勾任何东西时按钮是死的：能点、但弹一个"要删 0 个吗"更糟
            disabled={selected.length === 0}
            onClick={() => void askRemove()}
            title="删除勾选的视频的字幕缓存（生词本保留）"
          >
            删除所选{selected.length > 0 ? ` (${selected.length})` : ''}
          </button>
          <button
            type="button"
            className="library-collapse"
            data-testid="library-collapse"
            onClick={toggleCollapsed}
            title="收起视频库"
            aria-label="收起视频库"
            aria-expanded
          >
            ‹
          </button>
        </header>

        {status === 'ready' && items.length === 0 && (
          <p className="placeholder" data-testid="library-empty">
            还没有加载过视频。在上面粘贴一个 YouTube 链接开始。
          </p>
        )}

        <ul className="library-list" data-testid="library-list">
          {items.map((item) => (
            <li
              key={item.videoId}
              className="library-item"
              data-testid="library-item"
              data-video-id={item.videoId}
              /*
                正在播的那一个。高亮由 CSS 按这个属性画
                （.library-item[data-current='true']）。
              */
              data-current={item.videoId === currentVideoId}
            >
              {/*
                勾选框和标题是**兄弟节点**，`<li>` 上没有 onClick——
                所以"点勾选框会顺手换视频"在结构上就不可能发生。
                挂在 li 上再 stopPropagation 也能做到，但那种写法
                每加一个子控件都得记得挡一次，漏一次就变成一个很烦人的 bug。
              */}
              <input
                type="checkbox"
                className="library-check"
                data-testid="library-check"
                checked={selected.includes(item.videoId)}
                onChange={() => toggle(item.videoId)}
                aria-label={`选择 ${item.title}`}
              />

              <div className="library-info">
                {/*
                  ⚠️ **刻意不给 title 属性**：原生 tooltip 的延迟由系统决定
                  （实测 1~2 秒），网页改不了，而且会和下面那个自定义提示
                  一前一后叠出来两层。

                  读屏不受影响——按钮的**文本内容本身就是完整标题**，
                  截断只发生在 CSS 的显示层面（overflow + ellipsis 不改变
                  accessible name）。所以这里不需要再加一个和文本一模一样的
                  aria-label，那只是同一句话说两遍。
                */}
                <button
                  type="button"
                  className="library-title text-button truncate"
                  data-testid="library-open"
                  onClick={() => onOpen(`https://www.youtube.com/watch?v=${item.videoId}`)}
                  onMouseEnter={(e) => tip.show(e.currentTarget, item.title)}
                  onMouseLeave={tip.hide}
                  // 键盘走到这儿时也给，和鼠标一致；移开 / 失焦立刻收
                  onFocus={(e) => tip.show(e.currentTarget, item.title)}
                  onBlur={tip.hide}
                >
                  {item.title}
                </button>
                <span className="library-meta">
                  <span data-testid="library-duration">{formatTime(item.durationMs)}</span>
                  {' · '}
                  <span data-testid="library-opened">{formatDate(item.lastOpenedAt)}</span>
                </span>
              </div>
            </li>
          ))}
        </ul>

        {tip.node}

        {/*
          删除确认框。app 内组件，不用浏览器原生 confirm：原生对话框会阻塞主进程，
          而且 E2E 根本点不到它（§4A.1）。

          同样 portal 到 body + 全屏遮罩：画在侧栏里的话，列表长的时候
          它会落在滚动区的最底下，用户点完「删除所选」看不到任何反应，
          得一路拉到底才发现确认框在那儿等着。
        */}
        {confirming &&
          createPortal(
            <div
              className="modal-backdrop"
              data-testid="library-confirm-backdrop"
              // 点遮罩空白处 = 取消。只认落在遮罩自己身上的那一下，
              // 否则在弹窗里按下、拖到外面松手也会被当成点了遮罩
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) cancelRemove()
              }}
            >
              <div
                className="modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="library-confirm-title"
                data-testid="library-confirm"
              >
                <p id="library-confirm-title" data-testid="library-confirm-text">
                  要删除勾选的 {selected.length} 个视频的字幕缓存吗？
                </p>
                {/*
                  有牵连的生词时**必须说出条数**：用户最怕的是"删缓存会不会把生词也删了"。
                  只说"生词保留"不够——他想知道这次牵涉到自己多少条。
                */}
                {vocabCount > 0 && (
                  <p className="note" data-testid="library-confirm-vocab">
                    生词本里有 {vocabCount} 条来自这些视频，删除后生词保留，
                    但点「回到原句」时需要重新联网抓字幕。
                  </p>
                )}
                <div className="modal-actions">
                  {/* 取消**排在前面**，而且拿默认焦点：回车是取消，不是删除 */}
                  <button
                    type="button"
                    ref={cancelRef}
                    data-testid="library-confirm-cancel"
                    onClick={cancelRemove}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="danger"
                    data-testid="library-confirm-ok"
                    onClick={() => void confirmRemove()}
                  >
                    删除
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )}
      </aside>
    </>
  )
}
