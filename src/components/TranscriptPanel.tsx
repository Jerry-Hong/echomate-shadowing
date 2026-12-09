import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { maskedWordIndices, splitWords } from '@shared/mask'
import { hasOwnPunctuation } from '@shared/punctuation-rule'
import { findActiveUnitIndex } from '@shared/transcript'
import { CaptionsProgress } from './CaptionsProgress'
import { LookupCard } from './LookupCard'
import { MaskControls } from './MaskControls'
import { useCaptionsStore } from '../store/captions'
import { useLookupStore } from '../store/lookup'
import { useMaskStore } from '../store/mask'
import { usePlayerStore } from '../store/player'
import { useUiStore } from '../store/ui'

/** 一个词的样子：字母数字，中间允许撇号和连字符（don't、well-known）。和 shared/mask 切词的口径一致 */
const WORD = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu

/**
 * 把一句话铺成可渲染的片段：遮盖的色块（v2-M2 §4B）+ 被查的词的高亮（v2.2）。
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
 * 被查的那一段包在 `<mark class="ep-hit">` 里（蓝底白字，全应用唯一的蓝色）。
 * 它**只包没被遮的文字**：被遮的词本来就点不中，也不该因为拖选扫过去就透出底色。
 *
 * ⚠️ 不管怎么包，这一句的 `textContent` 始终等于原文——
 * 点词时要靠"点在第几个字符上"反推是哪个词，多一个字少一个字都会错位。
 */
export function renderSentence(
  text: string,
  sentenceIndex: number,
  seed: number,
  ratio: number,
  masking = true,
  hit: { start: number; end: number } | null = null,
): ReactNode[] {
  const segments = splitWords(text)
  const wordCount = segments.reduce((n, s) => (s.wordIndex >= 0 ? n + 1 : n), 0)
  const masked = masking
    ? maskedWordIndices(seed, sentenceIndex, wordCount, ratio)
    : new Set<number>()

  const out: ReactNode[] = []
  let offset = 0
  segments.forEach((seg, k) => {
    const start = offset
    const end = offset + seg.text.length
    offset = end

    if (seg.wordIndex >= 0 && masked.has(seg.wordIndex)) {
      out.push(
        <span key={k} className="mask" data-testid="masked-word">
          <span className="mask-ghost">{seg.text}</span>
        </span>,
      )
      return
    }

    // 这一段和高亮区间的交集
    const from = hit ? Math.max(start, hit.start) : end
    const to = hit ? Math.min(end, hit.end) : end
    if (from >= to) {
      out.push(seg.text)
      return
    }
    if (from > start) out.push(seg.text.slice(0, from - start))
    out.push(
      <mark key={k} className="ep-hit" data-testid="lookup-hit">
        {seg.text.slice(from - start, to - start)}
      </mark>,
    )
    if (to < end) out.push(seg.text.slice(to - start))
  })
  return out
}

/** `node` 里第 `offset` 个字符之前，`root` 一共有多少个字符（把 DOM 位置换算成原文下标） */
function textOffsetIn(root: Node, node: Node, offset: number): number {
  const range = document.createRange()
  range.selectNodeContents(root)
  range.setEnd(node, offset)
  // Range.toString() 不看 user-select，幽灵文字也算在内——正好和原文下标对得上
  return range.toString().length
}

/** 原文的 [start, end) 这一段在屏幕上占的矩形（一个词折行时会有两个） */
function rectsOfSpan(root: Node, start: number, end: number): DOMRect[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let seen = 0
  let started = false
  let node: Node | null
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length ?? 0
    if (!started && start < seen + len) {
      range.setStart(node, start - seen)
      started = true
    }
    if (started && end <= seen + len) {
      range.setEnd(node, end - seen)
      return [...range.getClientRects()]
    }
    seen += len
  }
  return []
}

/**
 * 「遮盖选项」浮层（v2.2，设计稿 Shadow 字幕栏头部的第二个文字按钮）。
 *
 * 原来常驻在右列顶上的三样东西都收在这里：遮盖模式和比例、「跟随播放」、
 * 以及「更多…」浮层里的字幕信息和「补标点」。它们都是偶尔才动一下的设置，
 * 常驻的话占着字幕栏最上面的位置，把真正要看的全文挤下去（评估报告 E3）。
 *
 * **数据一个都没少，只是换了个地方**：testid 和 data-* 原样搬过来，
 * 所以遮盖和字幕信息那两组用例验的仍然是同一批元素，只是要先把浮层点开。
 */
function OptionsPopover({
  onClose,
  follow,
  onFollow,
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
  follow: boolean
  onFollow: (next: boolean) => void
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
      if ((target as HTMLElement).closest?.('[data-testid="mask-options"]')) return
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
      className="ep-options"
      data-testid="transcript-info"
      ref={ref}
      role="dialog"
      aria-label="遮盖选项"
    >
      <MaskControls />

      {/* 开和关两态的设置一律是滑动开关（设计稿 Components） */}
      <button
        type="button"
        className={`switch ${follow ? 'on' : ''}`}
        data-testid="follow-toggle"
        data-follow={follow}
        role="switch"
        aria-checked={follow}
        onClick={() => onFollow(!follow)}
      >
        <span className="switch-track" aria-hidden="true">
          <span className="switch-knob" />
        </span>
        <span className="switch-label">跟随播放</span>
      </button>
      <p className="ep-options-note">打开时，当前句会自动滚到看得见的位置。</p>

      <p className="ep-label ep-options-head">字幕信息</p>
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
        <div className="ep-options-actions">
          {/*
            「重新补标点」：绕开标点缓存重问模型，不重抓字幕。
            没有它的话，换了模型、或者上次补出来的结果不理想，就彻底没有出路了——
            标点缓存按视频只存一份，而字幕缓存又让整条预处理链根本走不到。
          */}
          {source === 'auto' && (
            <button
              type="button"
              className="ep-link"
              data-testid="repunctuate"
              onClick={onRepunctuate}
              title="重新用当前配置的模型补一遍标点（不重抓字幕）"
            >
              {punctuated ? '重新补标点' : '补标点'}
            </button>
          )}
          {cached && (
            <span className="ep-small" data-testid="from-cache">
              读自本地库
            </span>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 字幕栏（v2.2，设计稿 Shadow 的右栏）：头部 + 按句排的全文 + 底部一行提示。
 * 跟着播放标出当前句；每句句尾有一个重播按钮；文字可以划选查词。
 */
export function TranscriptPanel({ onChangeVideo }: { onChangeVideo: () => void }) {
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
  const title = useCaptionsStore((s) => s.title)
  /** 这份字幕属于哪个视频（取自返回结果，v2.1-M7-5b）。e2e 靠它分辨「字幕有没有串台」 */
  const captionsVideoId = useCaptionsStore((s) => s.videoId)

  const playUnit = usePlayerStore((s) => s.playUnit)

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
  // 跟的是 shadowIndex 而不是播放位置：停在句末等跟读时，
  // 播放位置已经越过这句末尾、落进下一句的区间了，按位置高亮会提前跳走。
  // 读到末尾之后（-1）才退回按位置找。
  const activeIndex = usePlayerStore((s) =>
    s.shadowIndex >= 0 ? s.shadowIndex : findActiveUnitIndex(units, s.currentMs),
  )

  const pending = useLookupStore((s) => s.pending)
  const lookupOpen = useLookupStore((s) => s.status !== 'idle')
  const lookupIndex = useLookupStore((s) => s.contextIndex)
  const select = useLookupStore((s) => s.select)
  const queryDict = useLookupStore((s) => s.queryDict)
  /** 正开着查词卡片的那一句里，被查的那一段（要标成蓝底白字）。没有就是 null */
  const hitSpan = lookupOpen && pending && pending.unitIndex >= 0 ? pending.span : null

  const [follow, setFollow] = useState(true)
  /** 「遮盖选项」浮层开着吗。纯界面状态，**不存** */
  const [optionsOpen, setOptionsOpen] = useState(false)
  const closeOptions = useCallback(() => setOptionsOpen(false), [])
  const openSettings = useUiStore((s) => s.openSettings)
  const bodyRef = useRef<HTMLDivElement>(null)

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
   * 字幕还没好（或没抓到）：这一栏显示「正在准备字幕」的三步（v2.2）。
   *
   * 仍然渲染 `<section data-testid="transcript">` 并带上 data-status，
   * 这样"字幕区在不在"和"里面是什么"是两件能分开验的事。
   * 还没加载视频（idle）时整个播放视图是藏着的，这里只留一个空壳。
   */
  if (status !== 'ready') {
    return (
      <section
        className="ep-transcript"
        aria-label="字幕"
        data-testid="transcript"
        data-status={status}
        data-video-id={captionsVideoId ?? ''}
      >
        {status !== 'idle' && <CaptionsProgress onChangeVideo={onChangeVideo} />}
      </section>
    )
  }

  /**
   * 查这一段。已经在查同一句里的同一段就不重复查——双击一个词时，
   * 第一下点击已经查过了，第二下松手时浏览器又选中了同一个词。
   */
  const lookUp = (text: string, unitIndex: number, span: { start: number; end: number }) => {
    const cur = useLookupStore.getState()
    if (
      cur.status !== 'idle' &&
      cur.pending?.unitIndex === unitIndex &&
      cur.pending.span?.start === span.start &&
      cur.pending.span.end === span.end
    ) {
      return
    }
    /**
     * context 直接取 `units[i].text`，**不读 DOM 的 textContent**（v2-M2 §4B.6）。
     * 模型要靠完整句子消歧（bank 是银行还是河岸）、生词本也该存完整句子——
     * 这样"遮盖污染查词上下文"在结构上就不可能发生。
     */
    if (select(text, units[unitIndex]?.text ?? '', unitIndex, span)) void queryDict()
  }

  /** 事件落在哪一句的文字上。不在任何一句的文字里就是 null */
  const sentenceOf = (node: Node | null): { el: HTMLElement; index: number } | null => {
    const start = node?.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement | null)
    const el = start?.closest<HTMLElement>('[data-testid="sentence-text"]') ?? null
    const row = el?.closest<HTMLElement>('[data-testid="sentence"]')
    if (!el || !row) return null
    return { el, index: Number(row.dataset.index ?? -1) }
  }

  /**
   * 拖选（或键盘选区）：查选中的那一段，词组或整句。
   * 返回"这次是不是一个选区"——是的话就不再当成单击处理。
   */
  const lookUpSelection = (): boolean => {
    const sel = window.getSelection()
    const body = bodyRef.current
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !body) return false

    const range = sel.getRangeAt(0)
    if (!body.contains(range.commonAncestorContainer)) return false

    /**
     * 选区碰到任何一个被遮的词 → **不查**（§4B.4）。否则一选中就把答案泄出去了。
     *
     * 判的是**选区和色块元素相不相交**，不是"选区文本里有没有那个词"——
     * 色块里的字是 `user-select: none` 的，根本不进选区文本，
     * 按文本判永远为假，等于没判。
     */
    for (const m of body.querySelectorAll('.mask')) {
      if (range.intersectsNode(m)) return true
    }

    // 上下文取选区**起点**所在的那一句
    const at = sentenceOf(range.startContainer)
    if (!at || at.index < 0) return true

    const start = textOffsetIn(at.el, range.startContainer, range.startOffset)
    // 选区拖出了这一句：高亮只标到这一句的句末
    const end = at.el.contains(range.endContainer)
      ? textOffsetIn(at.el, range.endContainer, range.endOffset)
      : (at.el.textContent?.length ?? start)
    lookUp(sel.toString(), at.index, { start, end })
    return true
  }

  /**
   * **单击一个词就查这个词**（v2.2，评估报告 E1）。
   *
   * 以前要先划选、再点冒出来的「查『xxx』」气泡，而且整句是个"点一下重播"的按钮，
   * 选词的第一下点击会先把视频跳走。现在文字区域只管查词，重播在句尾那个小按钮上。
   *
   * 怎么知道点的是哪个词：问浏览器"这个坐标落在第几个字符上"，换算成原文下标，
   * 再在原文里找盖住这个下标的那个词。点在空白、标点、被遮的色块上都不查。
   */
  const onPointerUp = (e: React.MouseEvent) => {
    if (lookUpSelection()) return

    const target = e.target as HTMLElement
    // 色块（被遮的词）和句尾的重播按钮都不是"点了一个词"
    if (target.closest('.mask, button')) return
    const at = sentenceOf(target)
    if (!at || at.index < 0) return
    const text = units[at.index]?.text
    if (!text) return

    const caret = document.caretRangeFromPoint(e.clientX, e.clientY)
    if (!caret || !at.el.contains(caret.startContainer)) return
    const offset = textOffsetIn(at.el, caret.startContainer, caret.startOffset)

    for (const m of text.matchAll(WORD)) {
      const start = m.index
      const end = start + m[0].length
      if (offset < start || offset > end) continue
      /**
       * 光标位置落在词的边界上时（两个词之间的空白、句尾的空白处），
       * "离得最近的字符位置"会是某个词的头或尾，但其实没点在它上面。
       * 所以再量一次：点的坐标真的在这个词的矩形里才算。
       */
      const inside = rectsOfSpan(at.el, start, end).some(
        (r) =>
          e.clientX >= r.left - 1 &&
          e.clientX <= r.right + 1 &&
          e.clientY >= r.top &&
          e.clientY <= r.bottom,
      )
      if (inside) {
        lookUp(m[0], at.index, { start, end })
        return
      }
    }
  }

  return (
    <section
      className="ep-transcript"
      aria-label="字幕"
      data-testid="transcript"
      data-status={status}
      data-video-id={captionsVideoId ?? ''}
      data-unit-count={units.length}
      data-cue-count={cueCount}
      data-active-index={activeIndex}
      /* 遮盖控件收进了浮层，当前的模式和比例在这儿也挂一份：不点开浮层也看得出（测试同理） */
      data-mask-mode={maskMode}
      data-mask-ratio={maskRatio}
    >
      {/*
        字幕栏的头（v2.2，设计稿 Shadow）：小标签、视频标题、句数和字幕类型、两个文字按钮。
        「换一个视频」回首屏——播放视图里没有链接输入框，这是换视频的唯一入口。
      */}
      <header className="ep-transcript-title" data-testid="transcript-head">
        <span className="ep-label">字幕</span>
        <h1 data-testid="transcript-title">{title}</h1>
        <span className="ep-transcript-summary" data-testid="transcript-summary" data-source={source ?? ''}>
          {units.length} 句 · {source === 'auto' ? '自动字幕，断句可能不准' : sourceLabel}
        </span>
        <div className="ep-head-links">
          <button type="button" className="ep-link" data-testid="change-video" onClick={onChangeVideo}>
            换一个视频
          </button>
          <button
            type="button"
            className="ep-link"
            data-testid="mask-options"
            data-open={optionsOpen}
            aria-haspopup="dialog"
            aria-expanded={optionsOpen}
            onClick={() => setOptionsOpen((v) => !v)}
          >
            遮盖选项
          </button>
        </div>

        {optionsOpen && (
          <OptionsPopover
            onClose={closeOptions}
            follow={follow}
            onFollow={setFollow}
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
      </header>

      {/*
        只有自动字幕时**把后果说出来**（v2.2，评估报告 B2）。

        断句主要靠标点。自动字幕没有标点、又没配 AI 补标点时只能按停顿切，
        句子会在词组中间断开——而以前这里只有一句"AI 解词还没配好"，
        用户会以为句子本来就该这么切。现在先说后果，再给两个出路。

        补标点失败的具体原因（没配 key / key 被拒）接在后面：它是**可用降级**，
        不是错误，字幕还在、跟读照常，所以长得像一条说明而不是红色警告。
      */}
      {source === 'auto' && (
        <div className="ep-auto-note" data-testid="auto-caption-note" role="note">
          <p>
            这个视频只有自动字幕{!punctuated && !ownPunctuation ? '，而且没有标点' : ''}
            ，句子可能切得不准。
            <button type="button" className="ep-link" data-testid="auto-caption-change" onClick={onChangeVideo}>
              换一个有人工字幕的视频
            </button>
            {!punctuated && !ownPunctuation && (
              <>
                ，或者
                <button type="button" className="ep-link" data-testid="auto-caption-settings" onClick={openSettings}>
                  去设置配置 AI 服务
                </button>
                后在「遮盖选项」里补标点
              </>
            )}
            。
          </p>
          {punctuationError && (
            <p className="ep-small" data-testid="punctuation-note">
              {punctuationError.message}
              <span className="code"> [{punctuationError.code}]</span>
            </p>
          )}
        </div>
      )}

      {status === 'ready' && (
        <div className="ep-transcript-wrap">
          <div
            className="ep-transcript-body"
            data-testid="transcript-body"
            ref={bodyRef}
            onMouseUp={onPointerUp}
            // 键盘也能选（Shift + 方向键）：松手时按选区查
            onKeyUp={() => void lookUpSelection()}
          >
            {units.map((unit, i) => (
              <Fragment key={i}>
                {/*
                  **一句一行**。跟读本来就是一句一句地读，挤成一整段时当前句的标记
                  会横跨好几行、还和前后半句黏在一起。

                  文字和重播分开（v2.2，评估报告 E1）：以前整句是一个按钮，点一下从这句重播，
                  同一块文字又要支持划选查词——两个高频操作共用同一个点击区域，必然互相误触。
                  现在文字区域只管查词，重播在句尾那个小按钮上。
                */}
                <div
                  className="ep-sentence"
                  data-testid="sentence"
                  data-index={i}
                  data-active={i === activeIndex}
                  data-start-ms={unit.startMs}
                  data-end-ms={unit.endMs}
                  /*
                    本句由新讲话人开头（R0）。句首那个 `>>` 由 CSS 伪元素按这个属性画。

                    **刻意不把 `>>` 放进 unit.text**：那段文本同时是断句词数、
                    查词上下文和生词本 context 的来源，掺进记号三处都会错、且都不报错。
                  */
                  data-speaker-change={unit.speakerChange === true}
                  /* 这一句现在遮着没有（v2-M2 §4B）。界面断言仍然去量真实可见性，
                     这个属性只是让失败信息一眼看得出是哪一边错了 */
                  data-masked={isMasked(i)}
                >
                  <span className="ep-sentence-text" data-testid="sentence-text">
                    {/*
                      既不遮盖、也没有被查的词时原样铺一个字符串，不走分段渲染——
                      一百多句里绝大多数都是这种，没必要每句切一遍词。
                    */}
                    {isMasked(i) || (hitSpan && lookupIndex === i)
                      ? renderSentence(
                          unit.text,
                          i,
                          maskSeed,
                          maskRatio,
                          isMasked(i),
                          lookupIndex === i ? hitSpan : null,
                        )
                      : unit.text}
                  </span>
                  {/*
                    句尾的重播按钮。鼠标移到这一句上才显出来，键盘 Tab 到它时也显出来
                    （平时是透明的，不是不渲染——不然键盘用户根本到不了）。

                    ⚠️ 图标是 SVG、没有文字子节点：放成文字的话它会进这一句的 textContent，
                    框选整句复制时末尾多出一个字符。
                  */}
                  <button
                    type="button"
                    className="ep-replay"
                    data-testid="sentence-replay"
                    aria-label={`从第 ${i + 1} 句重播`}
                    onClick={() => playUnit(i)}
                  >
                    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2 6a4 4 0 1 0 1.3-2.95" />
                      <path d="M2 1.8v2.6h2.6" />
                    </svg>
                  </button>
                </div>
                {/*
                  查词结果**紧贴在被查的那一句下面**，在字幕流里（设计稿 Lookup）。
                  查的位置和结果在同一处，「收藏」不用再去另一列的底下找。
                */}
                {lookupOpen && lookupIndex === i && <LookupCard docked={false} />}
              </Fragment>
            ))}
          </div>
        </div>
      )}

      <p className="ep-transcript-foot" data-testid="transcript-foot">
        点一个词查词典，拖选查词组。鼠标移到某一句上，句尾会出现重播按钮。
      </p>
    </section>
  )
}
