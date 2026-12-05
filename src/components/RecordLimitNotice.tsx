import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { formatBytes, isRecordFull, RECORD_MAX_BYTES_LABEL } from '@shared/record-config'
import { usePlayerStore } from '../store/player'
import { useRecordingStore } from '../store/recording'

/**
 * 录音空间到顶时的提示条 + 「清理」的确认弹窗（v2-M4 §6.7）。
 *
 * ## 为什么是提示条，不是弹窗
 *
 * 到顶这件事发生在用户**正在跟读**的时候。弹一个模态框等于把他正在练的
 * 那一句打断，而这条消息并不紧急（已经录下来的一个字都不会丢）。
 * 横在 tab 栏下面、正文上面——和到点提醒（§5.1）同一个位置、同一个理由。
 *
 * ## 「取消」之后还剩什么
 *
 * 只关掉这条提示条。**不保存这件事照旧**（§6.7 的硬上限），而且跟读栏那个
 * 徽标会一直写着"录音已暂停：空间已满"（PlayerControls）——
 * §6.7 第 5 条明说了：不能让用户以为还在录、实际什么也没存。
 * 所以这里一个"要不要继续录"的开关都没有，关掉就只是关掉。
 *
 * ## 「清理」= 删除全部录音
 *
 * 不可恢复，所以先弹确认框，**沿用视频库那套整页遮罩 + 居中弹层**（§6.7）：
 * 和设置页里那个原地展开的确认（`.confirm.inline`）刻意不同——
 * 那个的上下文就在"已占用 523 MB"那一行旁边，用户的视线不用离开那个数字；
 * 而这一条是从提示条或跟读栏点进来的，背后页面可能正在播视频，
 * 得先把其它操作拦住。
 *
 * 为什么只有"全删"一条路：§6.7 定的「清理」就是删除全部。按视频、按日期
 * 挑着删需要一个列表界面（选哪些、各占多少），那是另一期的事；
 * 而此刻用户要的是"马上能继续录"。设置页始终有「删除全部录音」，
 * 两处删的是同一份东西（走同一条 `recording:clear`）。
 */
export function RecordLimitNotice() {
  /**
   * ⚠️ 判据里有 `record.enabled`：录音关着的人不该看到这条。
   *
   * 他的磁盘上可能确实躺着 600MB 的旧录音（上限 500MB），但**没有任何东西
   * 正在被拒**——这时候横一条"需要清理后才能继续录音"是纯噪音，
   * 而且会把他推去删掉自己还想留着的录音。真要清理，设置页一直都在。
   */
  const enabled = usePlayerStore((s) => s.record.enabled)
  const usage = useRecordingStore((s) => s.usage)
  const dismissed = useRecordingStore((s) => s.noticeDismissed)
  const confirming = useRecordingStore((s) => s.confirming)
  const dismiss = useRecordingStore((s) => s.dismissFullNotice)
  const askClear = useRecordingStore((s) => s.askClear)
  const cancelClear = useRecordingStore((s) => s.cancelClear)
  const clearAll = useRecordingStore((s) => s.clearAll)

  const cancelRef = useRef<HTMLButtonElement>(null)

  // 弹窗一出来焦点落在「取消」上：回车这时按下去是取消，不是删掉全部录音
  // （和视频库那个删除确认同一条规矩）
  useEffect(() => {
    if (confirming) cancelRef.current?.focus()
  }, [confirming])

  // Esc = 取消。挂在 window 上而不是弹窗元素上：焦点可能被用户点到别处，
  // 挂在元素上的 onKeyDown 那时就收不到了，而 Esc 必须总是管用
  useEffect(() => {
    if (!confirming) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelClear()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming, cancelClear])

  const full = isRecordFull(usage)
  // 上限就说用户选的那个档位名（"500 MB"）。测试缝把实际上限调小时
  // 落到 formatBytes 那一支，说的是**真正在生效**的那个数——
  // 显示一个和行为不一致的上限比显示一个陌生的数糟得多
  const limitLabel = RECORD_MAX_BYTES_LABEL[usage.maxBytes] ?? formatBytes(usage.maxBytes)

  return (
    <>
      {enabled && full && !dismissed && (
        <div className="record-limit notice" data-testid="record-limit-notice" role="status">
          {/*
            开头这一截用警示色加粗（交接包 3）：提示条是左对齐的一长串，
            不把"发生了什么"单拎出来的话，用户得读完整句才知道这条是坏消息。
          */}
          <strong className="notice-lead">⏸ 录音已暂停</strong>
          {/*
            ⚠️ 整句用**一个模板字符串**，不靠 JSX 的换行拼。
            JSX 里源码换行会变成一个空格，于是渲染出来是"上限 100 MB。 需要清理"——
            中文句子中间多一个半角空格，读起来像少了点什么。
            而 Playwright 的 toContainText 会把空白归一化，断言**抓不到**这种错。
          */}
          <span data-testid="record-limit-text">
            {`录音已占用 ${formatBytes(usage.bytes)}，达到你设置的上限 ${limitLabel}。需要清理后才能继续录音。`}
          </span>
          <button
            type="button"
            className="badge danger"
            data-testid="record-limit-clean"
            onClick={askClear}
          >
            清理
          </button>
          {/*
            「取消」只关掉这条。文案不写"继续录"之类的话——那个选项不存在
            （§6.7：硬上限），写成"知道了"会让人以为点完就接着录了。
          */}
          <button
            type="button"
            className="badge toggle"
            data-testid="record-limit-cancel"
            onClick={dismiss}
          >
            取消
          </button>
        </div>
      )}

      {confirming &&
        createPortal(
          <div
            className="modal-backdrop"
            data-testid="record-cleanup-backdrop"
            // 点遮罩空白处 = 取消。只认落在遮罩自己身上的那一下，
            // 否则在弹窗里按下、拖到外面松手也会被当成点了遮罩
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) cancelClear()
            }}
          >
            <div
              className="modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="record-cleanup-title"
              data-testid="record-cleanup"
            >
              <p id="record-cleanup-title" data-testid="record-cleanup-text">
                要删除全部 {usage.count} 句录音（{formatBytes(usage.bytes)}）吗？
                <strong>删掉就找不回来了。</strong>
              </p>
              <p className="note" data-testid="record-cleanup-note">
                删完就能接着录。只删录音，字幕、生词和学习时长一个都不动。
              </p>
              <div className="modal-actions">
                {/* 取消**排在前面**，而且拿默认焦点：回车是取消，不是删除 */}
                <button
                  type="button"
                  ref={cancelRef}
                  data-testid="record-cleanup-cancel"
                  onClick={cancelClear}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="danger"
                  data-testid="record-cleanup-ok"
                  onClick={() => void clearAll()}
                >
                  删除全部录音
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
