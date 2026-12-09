import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { maskedWordIndices, splitWords } from '@shared/mask'
import { hasOwnPunctuation } from '@shared/punctuation-rule'
import { hasValidRecording } from '@shared/recording'
import { findActiveUnitIndex } from '@shared/transcript'
import { formatTime } from '@shared/youtube'
import { KeychainNotice } from './KeychainNotice'
import { isYtDlpError } from './YtDlpNotice'
import { useCaptionsStore } from '../store/captions'
import { useLookupStore } from '../store/lookup'
import { useMaskStore } from '../store/mask'
import { usePlayerStore } from '../store/player'
import { useRecordingStore } from '../store/recording'

/**
 * 把一句话按遮盖结果铺成可渲染的片段（v2-M2 §4B）。
 *
 * 被遮的词长这样：
 *
 * ```html
 * <span class="mask"><span class="mask-ghost">don't</span></span>
 * ```
 *
 * 外层用 `::before` 画色块，内层那个"幽灵"是 `visibility: hidden` + `user-select: none`：
 *   · hidden 的文字**仍然占位** → 色块和真词**一样宽**，揭开时整行不跳动；
 *   · user-select: none → 框选整句时它不进 `Selection.toString()`，复制不出来。
 *
 * 没被遮的词和标点原样当字符串铺出去、**不套任何元素**——
 * 多一层 span 会让划词选区的边界行为跟着变，而那条路上压着一整组查词用例。
 */
export function renderSentence(
  text: string,
  sentenceIndex: number,
  seed: number,
  ratio: number,
): ReactNode[] {
  const segments = splitWords(text)
  const wordCount = segments.reduce((n, s) => (s.wordIndex >= 0 ? n + 1 : n), 0)
  const masked = maskedWordIndices(seed, sentenceIndex, wordCount, ratio)

  return segments.map((seg, k) =>
    seg.wordIndex >= 0 && masked.has(seg.wordIndex) ? (
      <span key={k} className="mask" data-testid="masked-word">
        <span className="mask-ghost">{seg.text}</span>
      </span>
    ) : (
      seg.text
    ),
  )
}

/**
 * 「更多…」浮层（v2-M5 §7.1 第 7 条，交接包 6a）。
 *
 * 原先字幕头上那一排七八个徽章（句数 / 条数 / 来源 / 时间精度 / 标点 /
 * 重新补标点 / 读自本地库）在 460px 宽的字幕列里会折成两三行，
 * 把真正要看的全文挤下去。常看的三样留在信息行上，其余收进这里。
 *
 * **数据一个都没少，只是换了个地方**：testid 和 data-* 原样搬过来，
 * 所以 captions 那一组用例验的仍然是同一批元素，只是要先把浮层点开。
 */
function TranscriptInfoPopover({
  onClose,
  unitCount,
  cueCount,
  sourceLabel,
  hasWordTimings,
  source,
  punctuated,
  ownPunctuation,
  punctLabel,
  punctuationError,
  cached,
  onRepunctuate,
}: {
  onClose: () => void
  unitCount: number
  cueCount: number
  sourceLabel: string
  hasWordTimings: boolean
  source: 'manual' | 'auto' | null
  punctuated: boolean
  ownPunctuation: boolean
  punctLabel: string
  punctuationError: { message: string; code: string } | null
  cached: boolean
  onRepunctuate: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  /**
   * 点外面 / 按 Esc 关掉。和今日目标浮层（StudyGoalPopover）同一套做法：
   * 用 mousedown 而不是 click——点在别的按钮上时先关浮层，
   * 那个按钮照常响应；用 click 的话顺序反过来，用户会觉得"第一下只是关浮层"。
   */
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (ref.current?.contains(target)) return
      // 触发器自己不算"外面"，否则点它会关一次又开一次
      if ((target as HTMLElement).closest?.('[data-testid="transcript-more"]')) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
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

  return (
    <div
      className="info-pop"
      data-testid="transcript-info"
      ref={ref}
      role="dialog"
      aria-label="字幕信息"
    >
      <p className="info-pop-head">字幕信息</p>

      <dl className="info-rows">
        <dt>句数</dt>
        <dd data-testid="unit-count">{unitCount} 句</dd>

        <dt>字幕条数</dt>
        <dd data-testid="cue-count">{cueCount} 条</dd>

        <dt>来源</dt>
        <dd data-testid="caption-source">{sourceLabel}</dd>

        <dt>时间精度</dt>
        <dd data-testid="word-timings">{hasWordTimings ? '含词级时间' : '仅整句时间'}</dd>

        {source === 'auto' && (
          <>
            <dt>标点</dt>
            <dd
              data-testid="punctuated"
              data-punctuated={punctuated}
              data-own-punctuation={ownPunctuation}
              title={
                punctuated
                  ? '原文没有标点，已用你配置的模型补好标点再断句'
                  : ownPunctuation
                    ? 'YouTube 字幕已带标点，无需 AI 补标点'
                    : (punctuationError?.message ??
                      '没配 LLM 或补标点没成功，这次只能按停顿断句')
              }
            >
              {punctLabel}
            </dd>
          </>
        )}
      </dl>

      {(source === 'auto' || cached) && (
        <div className="info-pop-actions">
          {/*
            「重新补标点」：绕开标点缓存重问模型，不重抓字幕。
            没有它的话，换了模型、或者上次补出来的结果不理想，就彻底没有出路了——
            标点缓存按视频只存一份，而字幕缓存又让整条预处理链根本走不到。
          */}
          {source === 'auto' && (
            <button
              type="button"
              className="link-btn"
              data-testid="repunctuate"
              onClick={onRepunctuate}
              title="重新用当前配置的模型补一遍标点（不重抓字幕）"
            >
              {punctuated ? '重新补标点' : '补标点'}
            </button>
          )}
          {cached && (
            <span className="info-pop-note" data-testid="from-cache">
              读自本地库
            </span>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 全文视图：按句排版整篇文本，跟着播放高亮当前句，点任意一句回切重播。
 *
 * **一句一行**（样式在 .sentence 上）。跟读本来就是一句一句地读，
 * 挤成一整段时当前句的高亮会横跨好几行、还和前后半句黏在一起，
 * 找行、回切、划词全都变难。
 */
export function TranscriptPanel() {
  const status = useCaptionsStore((s) => s.status)
  const units = useCaptionsStore((s) => s.units)
  const cueCount = useCaptionsStore((s) => s.cues.length)
  const source = useCaptionsStore((s) => s.source)
  const hasWordTimings = useCaptionsStore((s) => s.hasWordTimings)
  const punctuated = useCaptionsStore((s) => s.punctuated)
  /**
   * 字幕自己就带标点，所以这次**没去调模型**（v2-M0 §2.2）。
   *
   * 问的是和服务层**同一个** `hasOwnPunctuation`，不是另算一套——
   * 两边必然一致：补成功时 `punctuated` 为真、这个值根本用不上；
   * 跳过和失败时 cues 一个字没动，两边输入相同。
   */
  const ownPunctuation = useCaptionsStore((s) => !s.punctuated && hasOwnPunctuation(s.cues))
  const punctuationError = useCaptionsStore((s) => s.punctuationError)
  const repunctuate = useCaptionsStore((s) => s.repunctuate)
  const cached = useCaptionsStore((s) => s.cached)
  const error = useCaptionsStore((s) => s.error)
  /** 这份字幕属于哪个视频（取自返回结果，v2.1-M7-5b）。e2e 靠它分辨「字幕有没有串台」 */
  const captionsVideoId = useCaptionsStore((s) => s.videoId)

  const playUnit = usePlayerStore((s) => s.playUnit)
  const hasVideo = usePlayerStore((s) => s.videoId !== null)

  /**
   * 全文里**逐句回听**（v2-M4 §6.1）：有录音的句子旁边一个小麦克风图标。
   * 跟读完一段之后可以回头一句一句听，不用先把跟读停到那一句上。
   *
   * 失效的录音（断句变了，§6.4）**不显示图标**——判据和跟读栏那三个按钮
   * 共用 `hasValidRecording`，两处不可能给出不一样的答案。
   */
  const recordings = useRecordingStore((s) => s.entries)
  const recordListen = usePlayerStore((s) => s.recordListen)
  const reviewUnit = usePlayerStore((s) => (s.review?.fromTranscript ? s.review.unit : -1))

  /**
   * 遮盖（§4B）。
   *
   * `reveal`（边听边揭）比 `all`（始终遮盖）多看一个揭开记录——
   * 两者的区别只在这里，遮的位置和比例完全是同一套。
   */
  const maskMode = useMaskStore((s) => s.mode)
  const maskRatio = useMaskStore((s) => s.ratio)
  const maskSeed = useMaskStore((s) => s.seed)
  const revealed = useMaskStore((s) => s.revealed)
  const masking = maskMode === 'all' || maskMode === 'reveal'

  /**
   * 这一句现在遮不遮。
   *
   * 「始终遮盖」**永远不看揭开记录**（§4B.3：它不自动揭开，想看答案
   * 就切回「不遮盖」）——记录里有什么都不影响它。
   */
  const isMasked = (index: number) =>
    masking && !(maskMode === 'reveal' && revealed.has(index))

  // 选择器返回的是数字，只有当前句真的换了才重渲染——
  // 播放位置每 200ms 变一次，直接订阅 currentMs 会让整篇文本疯狂重渲染。
  //
  // 跟读模式下跟的是 shadowIndex 而不是播放位置：停在句末等跟读时，
  // 播放位置已经越过这句末尾、落进下一句的区间了，按位置高亮会提前跳走。
  const activeIndex = usePlayerStore((s) =>
    s.shadowMode && s.shadowIndex >= 0 ? s.shadowIndex : findActiveUnitIndex(units, s.currentMs),
  )

  const pending = useLookupStore((s) => s.pending)
  const select = useLookupStore((s) => s.select)
  const setPending = useLookupStore((s) => s.setPending)
  const queryDict = useLookupStore((s) => s.queryDict)

  const [follow, setFollow] = useState(true)
  /** 「更多…」浮层开着吗。纯界面状态，**不存**（§7.1 最后一条） */
  const [moreOpen, setMoreOpen] = useState(false)
  /*
    钥匙串说明点了「这次不用」的是哪一次结果。记对象而不是记布尔：
    再点一次「补标点」会换来一个新的结果对象，说明要重新出现——否则那颗按钮点了没反应。
  */
  const [keychainSkipped, setKeychainSkipped] = useState<object | null>(null)
  const closeMore = useCallback(() => setMoreOpen(false), [])
  const bodyRef = useRef<HTMLDivElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  const sourceLabel = source === 'manual' ? '人工字幕' : '自动字幕 (ASR)'
  /**
   * 标点那一格的三种说法。只有自动字幕才谈得上补标点：补成了要标出来，
   * 没补成更要标——没补成时断句只能靠停顿，质量明显不同，
   * 不标的话用户只会觉得"今天断句怎么变差了"。
   *
   * v2-M0 多出第三种：**字幕自己就带标点**（YouTube 新版 ASR 常见）。
   * 它和"没补成"看起来都是 punctuated=false，但对用户的含义完全相反——
   * 一个是"这次降级了"，一个是"本来就不需要"。挤在同一个「未补标点」里的话，
   * 用户会反复去点「补标点」想修一个根本不存在的问题，而每点一次都是真实花费。
   */
  const punctLabel = punctuated ? '已补标点' : ownPunctuation ? '自带标点' : '未补标点'

  // 当前句换了才滚，且只在它不在可见区域内时滚——
  // 否则每句都强行居中，读起来会一直在跳。
  useEffect(() => {
    if (!follow || activeIndex < 0) return
    const box = bodyRef.current
    const el = box?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    if (!box || !el) return

    // 用 getBoundingClientRect 算相对位置，不用 offsetTop：
    // offsetTop 是相对 offsetParent 的，哪天给某个祖先加了 position:relative，
    // 这段就会悄悄算错。
    const boxRect = box.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()

    if (elRect.top < boxRect.top || elRect.bottom > boxRect.bottom) {
      const delta = elRect.top - boxRect.top - box.clientHeight / 3
      box.scrollTo({ top: Math.max(0, box.scrollTop + delta), behavior: 'smooth' })
    }
  }, [activeIndex, follow])

  /**
   * 还没加载视频（交接包 6b 最后一条）。
   *
   * 以前这里直接 `return null`，于是整条字幕列是一片空白——用户看不出
   * 这一列是干什么的，也看不出"加载之后会有什么"。现在在正中说清楚
   * 这里会显示什么、能怎么用。
   *
   * 仍然渲染 `<section data-testid="transcript">`（data-status="idle"），
   * 这样"字幕区在不在"和"里面有没有东西"是两件能分开验的事。
   */
  if (status === 'idle') {
    return (
      <section
        className="transcript"
        aria-label="全文"
        data-testid="transcript"
        data-status={status}
        data-video-id={captionsVideoId ?? ''}
      >
        <div className="transcript-empty" data-testid="transcript-empty">
          <p className="transcript-empty-title">字幕会显示在这里</p>
          <p className="transcript-empty-hint">
            每句一段。点句子从这句重播，划选文字可以查词。
          </p>
        </div>
      </section>
    )
  }

  // 回切：跳到这句开头重播。跟读模式下这同时把"当前跟读句"换成它。
  const jumpTo = (index: number) => {
    if (!hasVideo) return
    playUnit(index)
  }

  /**
   * 划词。选完把「查词」气泡放到选区旁边。
   *
   * 气泡刻意放在滚动容器**外面**（wrap 里）：放在里面的话，点它会先触发
   * 容器的 mouseup，选区那时已经塌缩，pending 被清掉，气泡在 click 之前就消失了。
   */
  const onSelect = () => {
    const sel = window.getSelection()
    const body = bodyRef.current
    const wrap = wrapRef.current
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !body || !wrap) {
      setPending(null)
      return
    }

    const range = sel.getRangeAt(0)
    if (!body.contains(range.commonAncestorContainer)) {
      setPending(null)
      return
    }

    /**
     * 选区碰到任何一个被遮的词 → **不出查词按钮**（§4B.4）。
     * 否则一选中就把答案泄出去了。
     *
     * 判的是**选区和色块元素相不相交**，不是"选区文本里有没有那个词"——
     * 色块里的字是 `user-select: none` 的，根本不进选区文本，
     * 按文本判永远为假，等于没判。
     */
    for (const m of body.querySelectorAll('.mask')) {
      if (range.intersectsNode(m)) {
        setPending(null)
        return
      }
    }

    // 上下文取选区所在的那一句：释义靠它消歧（bank 是银行还是河岸）
    const start = range.startContainer
    const el = (start.nodeType === Node.TEXT_NODE ? start.parentElement : (start as HTMLElement))
    const sentenceEl = el?.closest<HTMLElement>('[data-testid="sentence"]')
    const unitIndex = Number(sentenceEl?.dataset.index ?? -1)
    /**
     * context 直接取 `units[i].text`，**不读 DOM 的 textContent**（v2-M2 §4B.6）。
     *
     * 这样"遮盖污染查词上下文"在结构上就不可能发生，不依赖色块里到底
     * 留没留幽灵文本。模型要靠完整句子消歧、生词本也该存完整句子——
     * 带洞的 context 两边都会悄悄变差，而且不会报错。
     * 真遇到对不上的（index 读不到）才退回 textContent。
     */
    const context =
      units[unitIndex]?.text ?? sentenceEl?.textContent?.trim() ?? ''

    const rect = range.getBoundingClientRect()
    const wrapRect = wrap.getBoundingClientRect()
    select(
      sel.toString(),
      context,
      rect.left - wrapRect.left,
      rect.bottom - wrapRect.top + 6,
      unitIndex,
    )
  }

  return (
    <section
      className="transcript"
      aria-label="全文"
      data-testid="transcript"
      data-status={status}
      data-video-id={captionsVideoId ?? ''}
      data-unit-count={units.length}
      data-cue-count={cueCount}
      data-active-index={activeIndex}
    >
      <header className="transcript-head" data-testid="transcript-head">

        {status === 'loading' && (
          <span
            className="badge"
            data-testid="transcript-loading"
            // 自动字幕第一次要多跑一轮补标点（按视频缓存，只这一次）。
            // 不说的话，用户只会觉得"这次怎么这么久"。
            title="自动字幕第一次加载会先补标点，可能要等十几秒；补完按视频存本地，之后不再等"
          >
            抓取中…
          </span>
        )}

        {status === 'ready' && (
          <>
            {/*
              字幕信息行（交接包 6a）。**一行、不换行**，460px 下要完整显示，
              所以这里只留最常看的三样：句数 · 来源 · 标点。
              其余的（字幕条数、时间精度）和两个操作收进「更多…」浮层——
              原先那一排七八个徽章在 460px 宽的字幕列里会折成两三行，
              把真正要看的全文挤下去。
            */}
            <span className="transcript-summary" data-testid="transcript-summary">
              {units.length} 句 · {sourceLabel} {source === 'auto' ? `· ${punctLabel}` : ''}
            </span>

            <button
              type="button"
              className={`badge toggle ${follow ? 'on' : ''}`}
              data-testid="follow-toggle"
              data-follow={follow}
              onClick={() => setFollow((v) => !v)}
              title="播放时是否自动把当前句滚到可见位置"
            >
              {follow ? '跟随播放 ✓' : '跟随播放'}
            </button>

            <button
              type="button"
              className="transcript-more"
              data-testid="transcript-more"
              data-open={moreOpen}
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
              title="字幕的详细信息和操作"
            >
              更多…
            </button>

            {moreOpen && (
              <TranscriptInfoPopover
                onClose={closeMore}
                unitCount={units.length}
                cueCount={cueCount}
                sourceLabel={sourceLabel}
                hasWordTimings={hasWordTimings}
                source={source}
                punctuated={punctuated}
                ownPunctuation={ownPunctuation}
                punctLabel={punctLabel}
                punctuationError={punctuationError}
                cached={cached}
                onRepunctuate={() => void repunctuate()}
              />
            )}
          </>
        )}
      </header>

      {/*
        ⚠️ yt-dlp 首次下载的三个码（NETWORK / YTDLP_DOWNLOAD / YTDLP_CHECKSUM）
        **故意不在这里显示**：它们由 YtDlpNotice 管（v2.1-M1 §4.4），那边还要说
        重试和"已缓存的视频照常可以回播"。两处都画的话同一条错误会说两遍，
        而且两段文案迟早会分叉。
      */}
      {status === 'error' && error && !isYtDlpError(error.code) && (
        <p className="alert" data-testid="transcript-error" role="alert">
          {error.message}
          <span className="code"> [{error.code}]</span>
        </p>
      )}

      {/*
        补标点失败是**可用降级**，不是错误：字幕还在、跟读照常。
        所以它长得像一条说明而不是红色警告——但必须说出具体原因和错误码，
        「未补标点」四个字没法区分"没配 key"和"key 被拒"。
      */}
      {status === 'ready' && punctuationError && punctuationError.code !== 'KEYCHAIN_CONSENT' && (
        <p className="note" data-testid="punctuation-note">
          {punctuationError.message}
          <span className="code"> [{punctuationError.code}]</span>
        </p>
      )}

      {/*
        补标点要用存着的 AI 密钥，而这一版应用还没访问过钥匙串：主进程没碰钥匙串、
        先把字幕不带标点地给了回来。这里先说明系统会问什么（Keychain.dc.html），
        用户点了继续才真的去取密钥；「这次不用」就按现在的断句跟读，不影响别的。
      */}
      {status === 'ready' &&
        punctuationError?.code === 'KEYCHAIN_CONSENT' &&
        keychainSkipped !== punctuationError && (
          <KeychainNotice
            kind="use"
            testId="punctuation-keychain"
            continueLabel="继续，补标点"
            onContinue={() => void window.api.keychainConsent().then(() => repunctuate())}
            onSkip={() => setKeychainSkipped(punctuationError)}
          />
        )}

      {status === 'ready' && (
        <div className="transcript-body-wrap" ref={wrapRef}>
          <div
            className="transcript-body"
            data-testid="transcript-body"
            ref={bodyRef}
            onMouseUp={onSelect}
            onKeyUp={onSelect}
          >
            {units.map((unit, i) => (
              <span
                key={i}
                className="sentence"
                data-testid="sentence"
                data-index={i}
                data-active={i === activeIndex}
                data-start-ms={unit.startMs}
                data-end-ms={unit.endMs}
                /*
                  本句由新讲话人开头（R0）。句首那个 `>>` 由 CSS 伪元素按这个属性画
                  （见 index.css 的 .sentence[data-speaker-change='true']::before）。

                  **刻意不把 `>>` 放进 unit.text**：那段文本同时是断句词数、
                  查词上下文和生词本 context 的来源，掺进记号三处都会错、且都不报错。
                */
                data-speaker-change={unit.speakerChange === true}
                /* 这一句现在遮着没有（v2-M2 §4B）。界面断言仍然去量真实可见性，
                   这个属性只是让失败信息一眼看得出是哪一边错了 */
                data-masked={isMasked(i)}
                role="button"
                tabIndex={0}
                title={`${formatTime(unit.startMs)} — 点击从这句重播，划选文字可查词`}
                onClick={() => {
                  // 划词时不要顺手回切——选中一个词再松手，视频跳走了，
                  // 人眼跟丢，这是最烦人的那种"顺便"。
                  const sel = window.getSelection()
                  if (sel && !sel.isCollapsed) return
                  jumpTo(i)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    jumpTo(i)
                  }
                }}
              >
                {/*
                  不遮盖时原样铺一个字符串，**不走分段渲染**：
                  多出来的那些 span 会让划词选区的边界行为跟着变，
                  而那条路上压着一整组查词用例。v1 行为一个字节不动。
                */}
                {isMasked(i) ? renderSentence(unit.text, i, maskSeed, maskRatio) : unit.text}

                {/*
                  这一句的回听入口。**只是播放入口**（§6.1）：
                  点它不改变当前跟读句、不跳转视频、不动播放器。

                  ⚠️ 必须 stopPropagation：外层那个 .sentence 的 onClick 是
                  「从这句重播」，不拦住的话点图标会顺手把视频跳走——
                  而这正是 §6.1 明说不该发生的事。
                */}
                {hasValidRecording(recordings, i, units) && (
                  /*
                    ⚠️ 图标那个字符由 CSS 的 ::before 画，**不作为文本子节点**——
                    和句首那个 `>>` 同一条规矩（见上面 data-speaker-change 的注释）。

                    放成文本子节点的后果（实测踩到过）：它会进这一句的
                    `textContent`，于是
                      · 框选整句再复制，粘出来末尾多一个 🎤；
                      · 查词上下文的兜底分支（units 读不到时用 textContent）
                        会把它一起送给模型；
                      · e2e 里"落库的文本 == 这一句的文本"直接变红。
                    CSS 生成的内容不进选区、不进 textContent，这三件事一次解决。
                  */
                  <button
                    type="button"
                    className="record-icon"
                    data-testid="record-icon"
                    data-index={i}
                    data-playing={reviewUnit === i}
                    aria-label={`听第 ${i + 1} 句的录音`}
                    title="听你自己读的这一句（不会跳转视频）"
                    onClick={(e) => {
                      e.stopPropagation()
                      void recordListen(i, true)
                    }}
                    onKeyDown={(e) => e.stopPropagation()}
                  />
                )}
              </span>
            ))}
          </div>

          {pending && (
            <button
              type="button"
              className="lookup-trigger"
              data-testid="lookup-trigger"
              data-term={pending.term}
              data-kind={pending.kind}
              style={{ left: pending.x, top: pending.y }}
              // 别让按下按钮把选区清掉——选区没了，双击选词再点查词就会落空
              onMouseDown={(e) => e.preventDefault()}
              /*
                ⚠️ v2.1-M2-3 起这里走的是**词典**，不再是 AI。
                点一下立刻出释义（离线、零成本、0.003 ms），AI 解词由卡片上的
                按钮按需触发（§5.3c）。接在 query() 上的表现是"划个词就花钱"。
              */
              onClick={() => void queryDict()}
            >
              查「{pending.term.length > 16 ? `${pending.term.slice(0, 16)}…` : pending.term}」
            </button>
          )}
        </div>
      )}
    </section>
  )
}
