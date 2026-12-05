import { useEffect, useState } from 'react'
import {
  formatBytes,
  isRecordFull,
  RECORD_MAX_BYTES_LABEL,
  RECORD_MAX_BYTES_OPTIONS,
} from '@shared/record-config'
import { usePlayerStore } from '../../store/player'
import { useRecordingStore } from '../../store/recording'

/**
 * 跟读录音（v2-M4 §6.1 / §6.5 / §6.7）。
 *
 * ## 隐私（§6.5，必须做）
 *
 * 开启之前，应用对用户的承诺是"录音只在本机处理，**不会上传、不会保存**"
 * （麦克风授权文案里那句）。开了录音保存就违背了"不会保存"，所以这一组
 * **必须**把新的事实说清楚：存在哪、会不会上传、怎么删。两处文案一起改
 * （这里 + electron-builder.yml 的 NSMicrophoneUsageDescription）。
 *
 * ## 默认关
 *
 * 和自动跟读同一个理由，但更硬：开着就会把你的声音写到磁盘上。
 * 老用户升级后也是关的（老库没有这个键 → 读出默认值 false）。
 *
 * ## 占用和「删除全部录音」始终显示
 *
 * §6.7 最后一行：和上限无关、和开关无关。录音关掉之后，之前录的还在盘上——
 * 这时候最需要的恰恰是"看见它占了多少、能一键删掉"。
 */
export function RecordSettings() {
  const record = usePlayerStore((s) => s.record)
  const vadError = usePlayerStore((s) => s.vadError)
  const setRecordEnabled = usePlayerStore((s) => s.setRecordEnabled)
  const setRecordMaxBytes = usePlayerStore((s) => s.setRecordMaxBytes)

  const usage = useRecordingStore((s) => s.usage)
  const loadUsage = useRecordingStore((s) => s.loadUsage)
  const clearAll = useRecordingStore((s) => s.clearAll)

  const [busy, setBusy] = useState(false)
  /** 删除不可恢复，所以先确认一次（沿用视频库那套 app 内弹层的做法，§6.7）*/
  const [confirming, setConfirming] = useState(false)

  /**
   * 到顶了没有（§6.7）。和主进程判拒、和提示条用的是**同一个** `isRecordFull`。
   * 这一组自己算一套的话，设置页说"还有空间"而每一句都在被拒。
   */
  const full = isRecordFull(usage)

  // 只读、不写。理由和 SegmentSettings 第 1 条一样
  useEffect(() => {
    void loadUsage()
  }, [loadUsage])

  const remove = async () => {
    setBusy(true)
    try {
      await clearAll()
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <section
      className="settings-group"
      data-testid="record-settings"
      data-enabled={record.enabled}
      data-max-bytes={record.maxBytes}
      data-used-bytes={usage.bytes}
      data-count={usage.count}
      /* 到顶了没有（§6.7）。挂出来是因为"现在到底还录不录"是这一组里
         最要紧的那个事实，而它不是任何一个旋钮的状态 */
      data-full={full}
    >
      <h3>跟读录音</h3>

      <span className="row">
        <button
          type="button"
          className={`badge toggle ${record.enabled ? 'on' : ''}`}
          data-testid="record-enabled"
          data-on={record.enabled}
          onClick={() => void setRecordEnabled(!record.enabled)}
        >
          {record.enabled ? '已开启 ✓' : '开启跟读录音'}
        </button>
        <span className="muted hint">
          开启后，每句跟读都会录下来，可以回听、和原声对比、不满意就重录。
          <strong>不需要</strong>同时开自动跟读——手动按空格跟读时一样会录。
        </span>
      </span>

      {/*
        麦克风失败在这一组里也要说一声：只开了录音的用户不会去看
        「自动跟读」那一组的报错（他压根没开那个开关）。
        文案按用途分开写，所以这里显示的是"跟读录音不可用"那一句（shared/mic.ts）。
      */}
      {record.enabled && vadError && (
        <p className="alert" data-testid="record-settings-error" role="alert">
          {vadError}
        </p>
      )}

      {/* §6.5 的隐私文案。说三件事：存在哪、不上传、怎么删 */}
      <p className="muted hint" data-testid="record-privacy">
        {/* 同上：整句一行。这里原来在"不会上传、"后面换行，渲染成了"不会上传、 不会同步" */}
        录音<strong>只保存在本机</strong>
        （应用数据目录里的 recordings 文件夹），不会上传、不会同步，也不参与查词和补标点这些联网功能。默认关闭，随时可以在下面一键删除全部录音。
      </p>

      {/*
        到顶了就在这一组里**也**说一句（§6.7 第 5 条：停止保存期间要一直看得见）。
        页面顶上那条提示条是可以被关掉的，而用户来设置页，多半正是因为
        "怎么不录了"——这一行要能直接回答他。
      */}
      {/*
        ⚠️ 下面这几段中文**整句不许跨行写**（和 RecordLimitNotice 里那条注释同一回事）：
        JSX 里**文本节点中间**的换行会变成一个半角空格，渲染出来是
        "就能继续录， 或者把上限调大一档"。行尾紧挨着标签的换行会被去掉，
        句子中间的不会——而 toContainText 会归一化空白，断言抓不到这种错。
      */}
      {full && (
        <p className="alert" data-testid="record-full-hint" role="status">
          已达上限，<strong>新录音不会再保存</strong>。删掉全部录音就能继续录，或者把上限调大一档。
        </p>
      )}

      <div className="row" data-testid="record-usage">
        <span className="knob-label">已占用</span>
        <span>
          {formatBytes(usage.bytes)}（{usage.count} 句）
        </span>
        <button
          type="button"
          className="badge danger"
          data-testid="record-clear"
          disabled={busy || usage.count === 0}
          onClick={() => setConfirming(true)}
        >
          删除全部录音
        </button>
      </div>

      {confirming && (
        <div className="confirm inline" data-testid="record-confirm" role="dialog" aria-modal="true">
          <p data-testid="record-confirm-text">
            删除全部 {usage.count} 句录音（{formatBytes(usage.bytes)}）？
            <strong>删掉就找不回来了。</strong>
          </p>
          <span className="row">
            <button
              type="button"
              className="badge"
              data-testid="record-confirm-cancel"
              onClick={() => setConfirming(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="badge danger"
              data-testid="record-confirm-ok"
              disabled={busy}
              onClick={() => void remove()}
            >
              删除
            </button>
          </span>
        </div>
      )}

      <div className="row" data-testid="record-max-options">
        <span className="knob-label">最多占用</span>
        {RECORD_MAX_BYTES_OPTIONS.map((bytes) => (
          <button
            key={bytes}
            type="button"
            className={`badge toggle ${record.maxBytes === bytes ? 'on' : ''}`}
            data-testid={`record-max-${bytes}`}
            data-selected={record.maxBytes === bytes}
            onClick={() => void setRecordMaxBytes(bytes)}
          >
            {RECORD_MAX_BYTES_LABEL[bytes]}
          </button>
        ))}
      </div>
      {/*
        ⚠️ 这里**不能说"删哪些由你决定"**（2026-10-16 Xixi 指出）：
        「清理」只有"删除全部录音"这一条路，按视频 / 按日期挑着删是另一期的事。
        文案承诺一个不存在的选择，用户到了上限才会发现——那时他正急着继续练。
      */}
      <p className="muted hint">
        录音为 WAV 格式，一句 5 秒约 160 KB。到了上限会<strong>停止保存新录音</strong>并提示你清理，不会自动删除旧录音。
      </p>
    </section>
  )
}
