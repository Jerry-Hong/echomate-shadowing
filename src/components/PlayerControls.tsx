import { useEffect, useRef } from 'react'
import { isRecordFull } from '@shared/record-config'
import { hasValidRecording } from '@shared/recording'
import { formatTime } from '@shared/youtube'
import { usePlayerStore } from '../store/player'
import { useRecordingStore } from '../store/recording'

/** 播放/暂停 + 进度条 + 跟读控制。 */
export function PlayerControls() {
  const status = usePlayerStore((s) => s.status)
  const currentMs = usePlayerStore((s) => s.currentMs)
  const durationMs = usePlayerStore((s) => s.durationMs)
  const toggle = usePlayerStore((s) => s.toggle)
  const seek = usePlayerStore((s) => s.seek)
  const beginScrub = usePlayerStore((s) => s.beginScrub)
  const endScrub = usePlayerStore((s) => s.endScrub)

  /**
   * 有没有视频。v2-M5 收尾之前这个组件只在有视频时才渲染，
   * 所以"没视频"这件事从来不用它自己判断；现在整条一直画着（交接包 §5），
   * 它必须自己知道。
   *
   * ⚠️ **不靠 `status === 'idle'` 代替它。** 现在两者确实一起成立
   * （`teardown()` 会把 status 一起设回 idle），但那是另一条轴的巧合：
   * status 说的是播放器就绪到哪一步，videoId 说的是有没有视频。
   * 借一个来代表另一个，哪天 status 多一个中间态就会漏。
   */
  const hasVideo = usePlayerStore((s) => s.videoId !== null)

  const playing = status === 'playing'
  // 播放器还没就绪时不让操作，避免点了没反应又不知道为什么
  const disabled = !hasVideo || status === 'idle' || status === 'loading' || status === 'error'

  return (
    // data-current-ms 是精确播放位置。进度条的 value 会被 step=1000 吸附到整秒，
    // 读它做断言会有最多 1 秒误差。
    <div
      className="controls"
      data-testid="controls"
      data-current-ms={currentMs}
      // 没视频时整条压暗（交接包 §5）。只管看得见的那一半，
      // 拦截由每个控件自己的 disabled 负责
      data-empty={!hasVideo}
    >
      <button
        type="button"
        className="play-toggle"
        data-testid="play-toggle"
        data-playing={playing}
        disabled={disabled}
        aria-label={playing ? '暂停' : '播放'}
        onClick={toggle}
      >
        {playing ? '❚❚' : '▶'}
      </button>

      <time className="clock" data-testid="time-current">
        {formatTime(currentMs)}
      </time>

      <input
        type="range"
        className="seek"
        data-testid="seek"
        min={0}
        max={durationMs || 0}
        step={1000}
        value={Math.min(currentMs, durationMs || currentMs)}
        disabled={disabled || durationMs === 0}
        aria-label="播放进度"
        onPointerDown={beginScrub}
        onChange={(e) => seek(Number(e.target.value))}
        onPointerUp={(e) => endScrub(Number((e.target as HTMLInputElement).value))}
      />

      <time className="clock" data-testid="time-duration">
        {formatTime(durationMs)}
      </time>
    </div>
  )
}

/**
 * 「先看一遍」（v2.2，Loading 画面）：字幕还没好时视频下面的那一行。
 *
 * 视频 0.4 秒就能播，字幕要等二十多秒——这段时间让用户先看着，而不是干等。
 * 所以这里只有普通的播放 / 暂停和时间，**没有进度条**：字幕一就绪，
 * 这一行就整个换成跟读控制，逐句往下走。
 *
 * testid 沿用播放条那一套（controls / play-toggle / time-*）：它就是那条播放条
 * 在这个画面里的样子，同一时刻只会渲染其中一个。
 */
export function WatchFirstBar({ waiting }: { waiting: boolean }) {
  const status = usePlayerStore((s) => s.status)
  const currentMs = usePlayerStore((s) => s.currentMs)
  const durationMs = usePlayerStore((s) => s.durationMs)
  const toggle = usePlayerStore((s) => s.toggle)

  const playing = status === 'playing'
  // 播放器还没就绪时不让操作，避免点了没反应又不知道为什么
  const disabled = status === 'idle' || status === 'loading' || status === 'error'

  return (
    <div className="ep-watch" data-testid="controls" data-current-ms={currentMs}>
      <button
        type="button"
        className="ep-btn"
        data-testid="play-toggle"
        data-playing={playing}
        disabled={disabled}
        onClick={toggle}
      >
        {playing ? (
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
            <path d="M2.5 2h2.5v8H2.5zM7 2h2.5v8H7z" />
          </svg>
        ) : (
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
            <path d="M3.5 2v8l6.5-4z" />
          </svg>
        )}
        {playing ? '暂停' : '先看一遍'}
      </button>
      <span className="ep-watch-time">
        <time data-testid="time-current">{formatTime(currentMs)}</time>
        {' / '}
        <time data-testid="time-duration">{formatTime(durationMs)}</time>
      </span>
      {waiting && <span className="ep-watch-note">字幕准备好后，这里会换成跟读控制</span>}
    </div>
  )
}

/**
 * 自动跟读（VAD）当下在做什么。
 *
 * 这一行是**唯一**告诉用户"它到底有没有在听"的地方。没有它的话，
 * 自动续播在用户眼里就是"有时候会自己往下播、有时候不会"，
 * 出了问题也没法判断是没听见还是判早了。
 */
function autoLabel(
  status: ReturnType<typeof usePlayerStore.getState>['vadStatus'],
  phase: ReturnType<typeof usePlayerStore.getState>['auto']['phase'],
): string {
  if (status === 'starting') return '正在准备麦克风…'
  if (status !== 'ready') return ''
  switch (phase) {
    case 'wait_speech':
      return '🎙 等你开口'
    case 'speaking':
      return '🎙 正在听'
    case 'silence':
      return '✓ 读完了，马上继续'
    case 'timed_out':
      return '⏱ 不等了'
    default:
      return ''
  }
}

/**
 * 停在某一句上时，这一行说的是**为什么停在这儿**（2026-10-16 真机改）。
 *
 * ⚠️ 超时那一支**不能说"读完了"**：用户压根没开口，这一句是等不到人声
 * 才停下的。原先这里只有一句"第 N 句读完了 — 跟读后按空格继续"，
 * 而超时的提示由 store 另存一份、在旁边再占一行，于是跟读栏上同时挂着
 * "第 5 句读完了"和"没听到你开口"——两行**互相打架**，用户看哪一行都不对。
 *
 * 现在只有一行，而且**从 `phase` 推出来**（超时这件事只有一个出处）。
 *
 * 两支都**不提"自动跟读"或"退回手动"**（§6C ⑩）：只开录音的人从来就在手动，
 * 跟他说"已退回手动"只会让人以为坏了。"按空格继续"两种情况下都成立。
 */
const pausedLabel = (index: number, timedOut: boolean): { main: string; sub: React.ReactNode } =>
  timedOut
    ? {
        main: `第 ${index + 1} 句停在这儿`,
        sub: (
          <>
            — 等了一会儿没听到你开口，按 <kbd className="kbd">空格</kbd> 继续
          </>
        ),
      }
    : {
        main: `第 ${index + 1} 句读完了`,
        sub: (
          <>
            — 跟读后按 <kbd className="kbd">空格</kbd> 继续
          </>
        ),
      }

/**
 * 录音标记上那行字（§6.1）。
 *
 * **只认 `micOpen`，不认 phase。** phase 和麦克风不是一回事：
 * `standby`（这一句读完了、停在这儿等你决定）和 `timed_out` 都是
 * "停在那儿但麦是关的"，这两种情况下写「正在录」就是在撒谎——
 * 用户会以为还在录，而实际上一个字节都没在写。
 * 麦开没开由状态机的 `isListening` 推出来（shared/shadow-vad.ts），
 * micOpen 如实反映引擎的实际状态。
 *
 * 抽成纯函数是为了能单测到最后这一环：`isListening(standby) === false`
 * 已经有单测压着，但"麦关着时这行字写什么"在它之前没有任何东西验。
 */
export function recordBadgeLabel(vadStatus: string, micOpen: boolean): string {
  if (vadStatus === 'starting') return '⏳ 麦克风准备中…'
  return micOpen ? '🔴 正在录' : '录音开着'
}

/**
 * 跟读卡片里的开关（v2-M5 §7.1，交接包 6a）。
 *
 * 从 `.badge.toggle`（一个写着「跟读模式 ✓」的胶囊）换成真正的开关样子：
 * 轨道 + 圆点 + 旁边一行字。**仍然是一个 `<button>`，testid 和 `data-on`
 * 一个字没动**——几十条用例靠它们找元素和判状态，换成 `<input type=checkbox>`
 * 会连带改掉键盘行为和读屏播报，没有必要。
 *
 * `✓` 从文字里去掉了：开没开现在由轨道的颜色和圆点位置表达，
 * 再缀一个勾是同一件事说两遍。
 */
function Switch({
  testId,
  on,
  disabled,
  label,
  title,
  onToggle,
}: {
  testId: string
  on: boolean
  disabled?: boolean
  label: string
  title: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className={`switch ${on ? 'on' : ''}`}
      data-testid={testId}
      data-on={on}
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={onToggle}
      title={title}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-knob" />
      </span>
      <span className="switch-label">{label}</span>
    </button>
  )
}

/**
 * 跟读控制条。单独一排，避免和普通播放控制混在一起——
 * 跟读模式下"继续"和"播放"是两件不同的事。
 *
 * v1-M5 加了「自动跟读」。它是**叠加层**：底下那套手动按钮
 * （空格 / 继续 / 重复本句）在任何子状态下都原样可用，
 * 自动只是替你按了一下「继续」。
 */
export function ShadowControls() {
  const units = usePlayerStore((s) => s.units)
  const shadowMode = usePlayerStore((s) => s.shadowMode)
  const shadowIndex = usePlayerStore((s) => s.shadowIndex)
  const pausedForShadow = usePlayerStore((s) => s.pausedForShadow)
  const stickyUnit = usePlayerStore((s) => s.stickyUnit)
  const setShadowMode = usePlayerStore((s) => s.setShadowMode)
  const shadowContinue = usePlayerStore((s) => s.shadowContinue)
  const shadowRepeat = usePlayerStore((s) => s.shadowRepeat)

  const record = usePlayerStore((s) => s.record)
  const micOpen = usePlayerStore((s) => s.micOpen)
  const review = usePlayerStore((s) => s.review)
  const recordPhase = usePlayerStore((s) =>
    s.review ? 'reviewing' : s.auto.phase === 'standby' ? 'standby' : s.record.enabled ? 'on' : 'off',
  )
  /**
   * 这一句有没有**还算数**的录音。有了才显示那三个按钮（§6.1）。
   *
   * 判据和全文里那个麦克风图标**共用** `hasValidRecording`（§6.4）：
   * 断句变过之后，失效的录音两处都不出现——各判一套的话，
   * 迟早变成"图标显示有录音、按钮却不出现"，而用户看不出为什么。
   */
  const recordings = useRecordingStore((s) => s.entries)
  const hasRecording = usePlayerStore((s) => hasValidRecording(recordings, shadowIndex, s.units))
  const saveError = useRecordingStore((s) => s.saveError)

  /**
   * 空间满了没有（§6.7）。**和主进程判拒用的是同一个函数**（`isRecordFull`）——
   * 各写一套的话，界面说"还在录"而每一句都被拒，用户完全看不出为什么。
   */
  const recordFull = useRecordingStore((s) => isRecordFull(s.usage))
  const askClear = useRecordingStore((s) => s.askClear)

  const vad = usePlayerStore((s) => s.vad)
  const vadStatus = usePlayerStore((s) => s.vadStatus)
  const vadError = usePlayerStore((s) => s.vadError)
  const vadNotice = usePlayerStore((s) => s.vadNotice)
  const phase = usePlayerStore((s) => s.auto.phase)
  const setAutoShadow = usePlayerStore((s) => s.setAutoShadow)

  const recordListen = usePlayerStore((s) => s.recordListen)
  const recordCompare = usePlayerStore((s) => s.recordCompare)
  const recordRerecord = usePlayerStore((s) => s.recordRerecord)
  const recordStopReview = usePlayerStore((s) => s.recordStopReview)
  const attachReviewAudio = usePlayerStore((s) => s.attachReviewAudio)

  const audioRef = useRef<HTMLAudioElement>(null)
  /**
   * 把 `<audio>` 交给 store（它才拿着播放器和状态机）。
   * 卸载时交还 null，否则跟读栏收起来之后 store 还握着一个已经不在
   * 文档里的元素——播是能播，但用户看不见也停不掉。
   */
  useEffect(() => {
    attachReviewAudio(audioRef.current)
    return () => attachReviewAudio(null)
  }, [attachReviewAudio])

  const hasUnits = units.length > 0
  /**
   * ⚠️ 自动跟读那行提示**只在它自己开着时**才说话。
   * 不加这道闸的话，只开了录音的人会看到"🎙 等你开口"——
   * 那句话承诺的是"读完我替你翻页"，而那恰恰是他没开的功能。
   */
  const auto = vad.enabled ? autoLabel(vadStatus, phase) : ''

  /**
   * 录音这一层的**持续可见**反馈（§6.1 手动跟读也录时，这是唯一的反馈：
   * 自动跟读那行提示这时候是不说话的）。
   *
   * §6.7 第 5 条：**停止保存期间这个标记必须一直看得见**，而且点它能清理。
   * 提示条可以被用户关掉（「取消」），关掉之后这里就是唯一的迹象——
   * 没有它的话，界面上一切如常，而每一句都在被拒。
   *
   * v2-M5 提成一个变量：它现在挂在第 1 行开关那一排的右端（交接包 6a），
   * 而那一行在跟读模式关着时也要画出来。条件里仍然有 `shadowMode`，
   * 行为和 v2-M4 一个字不差——跟读都没开的时候这个标记本来就不该出现。
   */
  const recordBadge =
    shadowMode && record.enabled ? (
      recordFull ? (
        /**
         * ⚠️ 满了的时候**不看 vadStatus**。
         *
         * "空间满了"是磁盘的事，"麦克风能不能用"是另一条轴，两者互不代表。
         * 跟着 vadStatus 收起来的话，麦克风那边一降级，
         * "录音已暂停"就连带消失——而那时候它更该在。
         */
        <button
          type="button"
          className="shadow-hint record-paused"
          data-testid="record-badge"
          data-full="true"
          onClick={askClear}
          title="录音空间已满，点一下清理全部录音，腾出空间继续录"
        >
          ⏸ 录音已暂停：空间已满
        </button>
      ) : vadStatus !== 'unavailable' ? (
        <span
          className="shadow-hint record-live"
          data-testid="record-badge"
          data-full="false"
          data-mic={micOpen}
        >
          {/* 麦关着时在文字前面画一个 7px 的红点（交接包 6a 的「录音开着」） */}
          {!micOpen && vadStatus !== 'starting' && <span className="dot bad" aria-hidden="true" />}
          {recordBadgeLabel(vadStatus, micOpen)}
        </span>
      ) : null
    ) : null

  return (
    <div
      className="shadow-bar"
      data-testid="shadow-bar"
      data-mode={shadowMode}
      // 有没有字幕可跟读。没有时整张卡压暗（交接包 01 号状态的 opacity .6）
      data-has-units={hasUnits}
      data-paused={pausedForShadow}
      data-index={shadowIndex}
      // 用户主动选中的那一句（点句子 / 重复本句 / 回到原句）。空 = 自动推进来的。
      // 挂出来是因为它决定"这一句停不停"，而那在界面上看不出区别
      data-sticky={stickyUnit ?? ''}
      data-vad-status={vadStatus}
      data-vad-phase={phase}
      /* 录音这一层现在处于什么状态。界面上有按钮和提示，这个属性只是让
         失败信息一眼看得出是哪一边错了（和 data-masked 同一个用法） */
      data-record={recordPhase}
      data-record-unit={hasRecording ? shadowIndex : ''}
      /* 录音到顶了没有（§6.7）。单独一个属性、不挤进 data-record：
         "空间满了"和"正在回听 / 停在当前句"可以**同时**成立，
         挤进一个属性的话其中一个必然被另一个盖掉 */
      data-record-full={recordFull}
      /* 麦克风此刻是不是真的开着（引擎的实际状态，不是"我们希望它开着"）。
         §6.2 要求"只在跟读停顿期间开麦"，而那件事在界面上看不出来——
         这个属性是它唯一的客观出口 */
      data-mic={micOpen ? 'open' : 'closed'}
    >
      {/* ---- 第 1 行：两个开关 + 右边的录音标记 ---- */}
      <div className="shadow-row shadow-switches">
        <Switch
          testId="shadow-toggle"
          on={shadowMode}
          disabled={!hasUnits}
          label="跟读模式"
          title="开启后播到每句结尾会自动暂停，等你跟读完再继续"
          onToggle={() => setShadowMode(!shadowMode)}
        />
        {/*
          自动跟读**一直在那儿**（跟读模式关着时是禁用的灰色），不再是
          "开了跟读才冒出来"。交接包 02 号状态就是这个样子：两个开关
          并排，用户一眼知道还有这么个功能，而不是开了跟读才发现。

          禁用条件里有 `!shadowMode`：自动跟读是叠在手动跟读上的一层，
          跟读模式关着时开它没有意义（它要替你按的那个「继续」都不存在）。
        */}
        <Switch
          testId="auto-shadow-toggle"
          on={vad.enabled}
          disabled={!hasUnits || !shadowMode}
          label="自动跟读"
          title="开启后，听到你读完这句就自动播下一句。随时可以按空格自己继续"
          onToggle={() => void setAutoShadow(!vad.enabled)}
        />

        <span className="shadow-row-end">{recordBadge}</span>
      </div>

      {!shadowMode && (
        <p className="shadow-off-hint" data-testid="shadow-off-hint">
          {hasUnits
            ? '打开跟读模式后，每句播到结尾会自动暂停，等你跟读完再继续。'
            : '加载视频后可以开启跟读。'}
        </p>
      )}

      {shadowMode && (
        <>
          {/* ---- 第 2 行：状态。左边说在哪一句，右边是进度 ---- */}
          <div className="shadow-row shadow-status">
            <span className="shadow-state" data-testid="shadow-state">
              {pausedForShadow ? (
                <>
                  <strong className="shadow-state-main">
                    {pausedLabel(shadowIndex, phase === 'timed_out').main}
                  </strong>{' '}
                  <span className="shadow-state-sub cue">
                    {pausedLabel(shadowIndex, phase === 'timed_out').sub}
                  </span>
                </>
              ) : shadowIndex >= 0 ? (
                <>
                  <span className="shadow-state-main">正在读第 {shadowIndex + 1} 句</span>{' '}
                  <span className="shadow-state-sub">— 读完会停下等你</span>
                </>
              ) : (
                <span className="shadow-state-main">已读到末尾</span>
              )}
            </span>
            {shadowIndex >= 0 && (
              <span className="shadow-progress" data-testid="shadow-progress">
                {shadowIndex + 1} / {units.length}
              </span>
            )}
          </div>

          {/* ---- 第 3 行：重复本句 + 继续 ---- */}
          <div className="shadow-row shadow-actions">
            <button
              type="button"
              className="shadow-btn"
              data-testid="shadow-repeat"
              disabled={shadowIndex < 0}
              onClick={shadowRepeat}
              title="回到本句开头重播"
            >
              ↺ 重复本句
            </button>

            {/*
              ⚠️ **只在停在句末时才是主按钮**（交接包 6a 第 3 行）。
              播放中它降为次要样式——那时候"该你了"还没发生，
              把它一直画成最醒目的按钮，等于把"现在轮到你"这个信号用废了。
            */}
            <button
              type="button"
              className={`shadow-btn grow ${pausedForShadow ? 'primary' : ''}`}
              data-testid="shadow-continue"
              data-primary={pausedForShadow}
              onClick={shadowContinue}
              title="播放下一句（空格）"
            >
              继续 ▶
            </button>
          </div>

          {/*
            v2-M4 回听 / 重录（§6.1）。**只在停在某句、而且这句已经有录音时出现**——
            没有录音时「听我的」「原声→我的」没有内容，「重录」也无从谈起。

            放在手动按钮和自动开关**之后**，理由和自动跟读开关一样：
            主角始终是「继续」和「重复本句」，这三个是读完之后才用得上的东西。
          */}
          {pausedForShadow && hasRecording && !review && (
            <div className="shadow-row shadow-review" data-testid="record-review-row">
              <span className="shadow-row-label">回听</span>
              <button
                type="button"
                className="shadow-btn"
                data-testid="record-listen"
                onClick={() => void recordListen()}
                title="听一遍自己刚读的"
              >
                ▶ 听我的
              </button>
              <button
                type="button"
                className="shadow-btn"
                data-testid="record-compare"
                onClick={() => void recordCompare()}
                title="先播这句原声，紧接着播你的录音"
              >
                ▶ 原声→我的
              </button>
              <button
                type="button"
                className="shadow-btn"
                data-testid="record-redo"
                onClick={() => void recordRerecord()}
                title="删掉这一句的录音，重新读一遍（读完会停在这句，先听效果）"
              >
                ↺ 重录
              </button>
            </div>
          )}

          {review && (
            <div className="shadow-row shadow-review">
              <span className="shadow-hint" data-testid="record-review-state">
                {review.kind === 'compare' && review.stage === 'original'
                  ? '🔊 原声…'
                  : '🎧 我的录音…'}
              </span>
              <button
                type="button"
                className="shadow-btn"
                data-testid="record-stop"
                onClick={recordStopReview}
                title="停下，回到这一句"
              >
                ■ 停
              </button>
            </div>
          )}

          {auto !== '' && (
            <div className="shadow-row">
              <span className="shadow-hint auto" data-testid="auto-shadow-state">
                {auto}
              </span>
            </div>
          )}

          {/*
            降级与超时提示。**安静回退，但不沉默**——自动跟读用不了的时候，
            跟读体验退回 v0 手动（一个字不差），但必须说清楚为什么。

            两条都跟着跟读模式一起收起来：跟读都关了还挂着一句
            "自动跟读不可用"，读起来像应用坏了，而其实什么都没坏。
          */}
          {/*
            ⚠️ 条件是"**有人要麦**"，不是"自动跟读开着"。只开了录音时麦克风
            一样会失败，而那时候 vad.enabled 是 false——漏掉的话，
            录音静默地什么都不录，界面上一个字都不说。
            文案本身按用途分开写（shared/mic.ts）。
          */}
          {(vad.enabled || record.enabled) && vadError && (
            <p className="alert inline" data-testid="vad-error" role="alert">
              {vadError}
            </p>
          )}
          {vadNotice && (
            <span className="shadow-hint" data-testid="vad-notice">
              {vadNotice}
            </span>
          )}

          {/* 录音存不上必须说出来（§6.4）：一声不响的话，用户下一次想回听才发现 */}
          {record.enabled && saveError && (
            <p className="alert inline" data-testid="record-error" role="alert">
              {saveError}
            </p>
          )}

        </>
      )}

      {/*
        回听用的 `<audio>`。
        · **渲染在 DOM 里**而不是 `new Audio()`：E2E 要能量到它真的拿到了数据、
          真的在播（§6.6：界面断言要验到"用户真的听得到"）。
        · **放在 shadowMode 的条件之外**：条件里的话，关一下跟读模式这个元素就
          没了，而 store 还握着一个已经不在文档里的节点——播是能播，
          用户看不见也停不掉（ref 的清理只在组件卸载时跑，不在条件切换时跑）。
      */}
      <audio
        data-testid="record-audio"
        ref={audioRef}
        hidden
        preload="auto"
        onEnded={recordStopReview}
      />
    </div>
  )
}
