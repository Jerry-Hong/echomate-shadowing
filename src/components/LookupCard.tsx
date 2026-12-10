import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { neighborsOf } from '@shared/explain-context'
import type { AiExplainInput, LookupKind } from '@shared/types'
import { DictBlock, SpeakIconButton, dictIpa, showsPron, wrapIpa } from './CardBody'
import { ExplainBlock } from './ExplainBlock'
import { Icon } from './Icon'
import { VocabCleanupNotice } from './VocabCleanupNotice'
import { useCaptionsStore } from '../store/captions'
import { useExplainStore } from '../store/explain'
import { useLookupStore } from '../store/lookup'
import { usePlayerStore } from '../store/player'
import { useSpeechStore } from '../store/speech'
import { useUiStore } from '../store/ui'

/** 卡片和被查的那一句之间留的缝 */
const FLOAT_GAP = 4
/** 卡片离字幕栏可视区上下边缘至少留这么多 */
const FLOAT_EDGE = 8
/**
 * 挑上下时按"至少这么高"来比，而不是按刚打开那一刻的高度。
 *
 * 刚打开时卡片里往往只有一行「查词典…」，按它比几乎总是"下面放得下"；
 * 释义一到卡片长到两三百像素，已经摆在下面的卡片又不许翻上去（那也是在手底下挪东西），
 * 结果就是一张很矮、一出来就要内滚的卡片。按一张带释义的普通卡片的高度预留，
 * 绝大多数词在第一次就挑对了边。
 */
const FLOAT_RESERVE = 360

/**
 * 把字幕里的查词卡片摆到那一句的正下方或正上方，返回收尾函数。
 *
 * 卡片（连同包着它的 `.ep-lookup-float`）仍是那一句后面的兄弟节点（DOM 顺序、Tab 顺序、
 * 读屏顺序都和以前一样），只是外层 `position: absolute`，相对字幕的滚动容器定位——所以它跟着字幕一起滚，
 * 那一句滚出可视区时它也跟着出去；它不占字幕流的位置，任何一句都不会被推动。
 *
 * 规则：
 *   1. 那一句下面到可视区底边放得下 → 贴在下面；
 *   2. 放不下、上面放得下 → 贴在那一句上面（底边对着那一句的顶）；
 *   3. 都放不下 → 放在空间大的一边，限高，卡片自己里面滚（标题行 sticky，关闭一直够得着）。
 *
 * ⚠️ **上下只在这一次挑定**（换了词会重新调用）。之后释义到了、讲解长出来，
 * 卡片在自己那一边变高，放不下就内滚——限高本来就是"那一边到可视区边缘"的全部空间，
 * 所以长高不用再算。已经摆在下面的卡片因为变高翻到上面，同样是在用户手底下挪东西。
 * 字幕栏尺寸变了（窗口缩放、那一句折行变了）时按挑定的那一边重算位置和限高。
 *
 * 不监听字幕滚动：用户滚走之后卡片跟着那一句走，不追着可视区重摆。
 */
function placeFloating(float: HTMLElement, card: HTMLElement, body: HTMLElement, row: HTMLElement): () => void {
  let side: 'below' | 'above' | null = null

  const place = () => {
    const box = body.getBoundingClientRect()
    const viewTop = box.top + body.clientTop
    const viewBottom = viewTop + body.clientHeight
    const r = row.getBoundingClientRect()
    const below = viewBottom - r.bottom - FLOAT_GAP - FLOAT_EDGE
    const above = r.top - viewTop - FLOAT_GAP - FLOAT_EDGE

    if (side === null) {
      // 量自然高度：先把上一次的限高拿掉（同一张卡片换了词时会带着）
      card.style.maxHeight = 'none'
      const need = Math.max(card.offsetHeight, FLOAT_RESERVE)
      side = below >= need ? 'below' : above >= need ? 'above' : below >= above ? 'below' : 'above'
    }

    // 那一句在滚动内容里的位置（和滚了多少无关）：卡片相对滚动容器定位，跟着内容走
    const toContent = (y: number) => y - viewTop + body.scrollTop
    if (side === 'below') {
      float.style.top = `${toContent(r.bottom + FLOAT_GAP)}px`
      float.style.transform = ''
    } else {
      // 底边对着那一句的顶：往上长，靠近那一句的那条边不动
      float.style.top = `${toContent(r.top - FLOAT_GAP)}px`
      float.style.transform = 'translateY(-100%)'
    }
    /*
      限高就是那一边到可视区边缘的全部空间，不设下限：设了下限的话，最矮的窗口里
      卡片会伸出可视区被裁掉——摆在上方时裁掉的正是标题行和关闭按钮。
      标题行是 sticky 的，再矮也先露出它。

      ⚠️ 只在卡片贴着的那条边（下方贴那一句的底、上方贴那一句的顶）还在可视区里时才重算限高。
      卡片锚在那一句上、不追可视区：那一句已经滚出去了再缩放窗口，量出来的"那一边的空间"
      是负的，夹成 0 之后卡片只剩一条边框，滚回来也不恢复（不监听滚动）。
      这时留着上一次的限高——那是那一句在可视区里时量的，滚回来时正合适。
      （挑边那一次那一句就不在可视区里——比如键盘查的是滚走了的当前句——就先不限高，
      宁可滚回来时卡片长一点，也不给一条什么都看不见的边框。）
    */
    const edge = side === 'below' ? r.bottom : r.top
    if (edge >= viewTop && edge <= viewBottom) {
      card.style.maxHeight = `${Math.max(side === 'below' ? below : above, 0)}px`
    }
    card.dataset.placement = side
  }

  place()
  // 字幕栏变高变矮（窗口缩放）、那一句折行变了（窗口变宽变窄）：按挑定的那一边重摆
  const ro = new ResizeObserver(place)
  ro.observe(body)
  ro.observe(row)
  return () => ro.disconnect()
}

const KIND_LABEL: Record<LookupKind, string> = {
  word: '单词',
  phrase: '词组',
  sentence: '句子',
}

/**
 * 查词卡片（v2.2，设计稿 Lookup）。
 *
 * ## 它在哪儿
 *
 * **浮在被查的那一句正下方**，盖在后面几句上面（`docked={false}`，由 TranscriptPanel 摆放，
 * 摆法见下面的 {@link placeFloating}）。v2.1 它在另一列的最底下，离划词的位置七百多像素，
 * 「收藏」按钮在窗口外面（评估报告 E2）。搜索框里查的词不来自任何一句，卡片就显示在
 * 搜索框上方（`docked={true}`，由 PlayPage 摆放）。两处是同一个组件、同一份状态，
 * 同一时刻只有一处会画出来。
 *
 * 字幕里那一张**不占字幕流的位置**（用户原话：「选字弹窗会改变高度，这样会导致有时候
 * 双击位置会改变」）。以前它插在字幕流里：一打开就把后面的句子往下推，词典结果到了、
 * 讲解一段段长出来又推一次，还会把自己滚进可视区——字幕在手底下移动，
 * 单击查词之后紧跟的第二下（双击一句 = 从这句播放）落到了别的句子上。
 * 现在打开、关闭、变高变矮，字幕里任何一句都不动，也不触发滚动。
 *
 * ## 它有什么
 *
 * 标题行：单词、音标、朗读、类型标签、关闭。然后是词典释义，再是两个按钮：
 * 「收藏到生词本」是主要按钮，「AI 讲解」是次要按钮——词典离线、零成本、立刻就有，
 * 是这张卡片的正文；AI 是要配置、要花钱的加餐。没配置 AI 服务时在按钮下面直说，
 * 而不是等用户点了再报错。
 *
 * 卡片上**没有「原句」那一行**了：原句就在卡片正上方。这也顺带关掉了一个口子——
 * 遮盖开着时，那一行曾经要专门把同句里被遮的词再盖一遍，不然答案就从卡片里漏出去。
 *
 * ## ⚠️ 讲解不是这张卡片的一个状态（v2.1-M3-4）
 *
 * **词典块一直在，讲解块追加在它下面**（见 ExplainBlock）。
 * "AI 塌了会不会把词典带下去"不取决于谁记得写对条件——两者没有共用的状态。
 */
export function LookupCard({ docked }: { docked: boolean }) {
  const status = useLookupStore((s) => s.status)
  const dict = useLookupStore((s) => s.dict)
  const dictLoading = useLookupStore((s) => s.dictLoading)
  const pending = useLookupStore((s) => s.pending)
  const error = useLookupStore((s) => s.error)
  const saved = useLookupStore((s) => s.saved)
  const saving = useLookupStore((s) => s.saving)
  const save = useLookupStore((s) => s.save)
  const close = useLookupStore((s) => s.close)
  const contextIndex = useLookupStore((s) => s.contextIndex)
  const videoId = usePlayerStore((s) => s.videoId)
  const videoTitle = useCaptionsStore((s) => s.title)

  const explainStatus = useExplainStore((s) => s.status)
  const explainText = useExplainStore((s) => s.text)
  const startExplain = useExplainStore((s) => s.start)

  const voice = useSpeechStore((s) => s.voice)
  const openSettings = useUiStore((s) => s.openSettings)
  const settingsOpen = useUiStore((s) => s.settingsOpen)

  const open = status !== 'idle' && contextIndex < 0 === docked
  const term = pending?.term ?? ''

  /**
   * 配没配 AI 服务。卡片一打开就问一次（设置关上之后再问一次——用户可能刚配好）。
   * null = 还不知道：那时不显示"要先配置"那句话，免得闪一下。
   *
   * 只问"有没有 key"，不发任何模型请求（`settings:get` 是本地读）。
   */
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null)
  useEffect(() => {
    if (!open || settingsOpen) return
    let alive = true
    void window.api.getSettings().then((res) => {
      if (alive) setAiConfigured(res.ok ? res.settings.keySource !== 'none' : null)
    })
    return () => {
      alive = false
    }
  }, [open, settingsOpen])

  /**
   * 搜索框上方那一张（docked）：出现、变高时保证它整张看得见。
   * 它在自己那一栏里，滚的是那一栏，不碰字幕。`nearest`：已经看得全就一动不动。
   *
   * ⚠️ 字幕里那一张**不许**这样做：把自己滚进可视区就是在用户手底下挪字幕（见文件头）。
   * 它靠摆在上方 / 下方、限高内滚来保证看得见（placeFloating）。
   */
  const ref = useRef<HTMLDivElement>(null)
  /** 字幕里那一张外面包的一层（见下面 return 处的说明）。搜索框上方那张没有 */
  const floatRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open && docked) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [open, docked, term, contextIndex, dictLoading, aiConfigured, explainStatus])

  /*
    字幕里那一张的位置：画出来之前就摆好（layout effect，不会先在错的地方闪一帧）。
    换了一个词 / 一句（pending 换了）重新挑上下；之后只跟着字幕栏的尺寸重算位置和限高。
  */
  useLayoutEffect(() => {
    if (!open || docked || !pending) return
    const card = ref.current
    const float = floatRef.current
    const body = float?.parentElement
    const row = body?.querySelector<HTMLElement>(`[data-testid="sentence"][data-index="${contextIndex}"]`)
    if (!card || !float || !body || !row) return
    return placeFloating(float, card, body, row)
  }, [open, docked, pending, contextIndex])

  if (!open || !pending) return null

  const kind = pending.kind
  const hasDict = !!dict && dict.entries.length > 0
  // 音标只在原样 / 大小写命中时给（见 showsPron）：词形还原命中时给的会是原形的音标
  const pron = hasDict && showsPron(dict) ? dictIpa(dict) : null

  /**
   * 这次解词交给主进程的东西。
   *
   * ⚠️ **搜索框里查的词不算"来自这个视频"**：`videoId` / `context` 都给 null。
   * DictSearch 刻意传空 context（见那边的注释），这里顺着它判断。
   * 硬塞上当前视频的话，之后在视频里查同一个词会得到一句
   * "这段讲解来自视频《当前这个》"——而它其实来自搜索框，不报错，只是在骗人。
   */
  const explainInput = (refresh: boolean): AiExplainInput | null => {
    if (!pending) return null
    const fromVideo = pending.context.trim() !== ''
    /*
      原句前后各两句（v2.1-M4-5）。点下按钮那一刻现取，不订阅 units：
      字幕在卡片开着时不会变，订阅只会让卡片多重渲染。
      ⚠️ 取的是 units[i].text——**完整原文**，不是屏幕上被遮盖之后的样子（同上面 context 的处理）。
    */
    const units = useCaptionsStore.getState().units
    const neighbors = fromVideo
      ? neighborsOf(
          units.map((u) => u.text),
          pending.unitIndex,
          pending.term,
        )
      : null
    return {
      term: pending.term,
      kind: pending.kind,
      context: fromVideo ? pending.context : null,
      videoId: fromVideo ? videoId : null,
      videoTitle: fromVideo ? videoTitle || null : null,
      neighbors,
      refresh,
    }
  }

  const runExplain = (refresh: boolean) => {
    const input = explainInput(refresh)
    if (input) void startExplain(input)
  }

  /**
   * 这一篇讲解**会不会跟着收藏存下来**（v2.1-M3-5）。
   *
   * 判据和 store 里那段**必须一致**：只有 `done` 且真的有正文（见 save()）。
   * 两边写歪了的表现是按钮说「收藏到生词本」、存下来却只有词典部分，
   * 或者反过来白写一句"讲解不会跟着存下来"——都不报错。
   */
  const explainSaves = explainStatus === 'done' && explainText.trim() !== ''

  /**
   * 讲解**不会**被收藏这件事要说出来（Xixi 2026-11-06 定，截图 24）。
   *
   * 屏幕上有半篇讲解（取消了 / 报错了）而收藏只存词典部分时才提：
   * 不说的表现是用户以为那半篇进了生词本，复习时才发现是空的。
   *
   * ⚠️ 判据里**必须带上"真的有正文"**：没配 key / key 被拒那两种情况下
   * 一个字都没生成，这时候提一句"讲解不会跟着存下来"是在说一件
   * 根本没发生的事（看截图 17 / 22 才发现的）。
   */
  const explainNotSaved = explainStatus !== 'idle' && explainText.trim() !== '' && !explainSaves

  /** 有东西可存：词典里有内容，或者有一篇跑完的讲解。和 store 的 save() 同一条判据 */
  const canSave = (!!dict && dict.entries.length > 0) || explainSaves

  const card = (
    <div
      ref={ref}
      className="ep-lookup"
      role="dialog"
      aria-label={kind === 'sentence' ? '这一句的查词结果' : `${term} 的词典释义`}
      data-testid="lookup-card"
      data-status={status}
      data-docked={docked}
      /* 字幕里那一张是浮层；摆在那一句的上方还是下方由 placeFloating 挂在 data-placement 上 */
      data-floating={!docked || undefined}
      /* 配没配 AI 服务，问到了才有值（'' = 还在问） */
      data-ai-configured={aiConfigured ?? ''}
    >
      <div className="ep-lookup-head">
        {/*
          词、音标、朗读是一组：一行放不下时音标和朗读整体折到第二行，
          不和别的挤在一起；类型和关闭始终在右上角。
        */}
        <div className="ep-lookup-main">
        {/* 整句太长，放不进 24px 的标题位：小一号、允许折行 */}
        <strong className="ep-lookup-term" data-testid="lookup-term" data-kind={kind}>
          {term}
        </strong>
        {/*
          音标只来自词典，并且标着来源（data-source）。原样 / 大小写命中时才有这一格：
          词典里有这个词但没收音标就如实说；词形还原命中时整格不出现（见 showsPron）。
        */}
        {pron && (
          <span className="ep-lookup-ipa" data-testid="lookup-pron" data-source={pron.source ?? ''}>
            {pron.ipa ? (
              <span data-testid="lookup-ipa">{wrapIpa(pron.ipa)}</span>
            ) : (
              <span data-testid="lookup-no-ipa">词典未收录音标</span>
            )}
          </span>
        )}
        {/*
          ⚠️ **读的是你选中的那个词**，不是词典命中的那个（Xixi 2026-11-05 定）：
          `stories` 读 stories 不读 story。查不到的词、整句也照样能读——朗读不依赖词典。
        */}
        <SpeakIconButton text={term} />
        </div>
        <span className="ep-lookup-kind" data-testid="lookup-kind">
          {KIND_LABEL[kind]}
        </span>
        <button
          type="button"
          className="ep-icon-btn"
          data-testid="lookup-close"
          aria-label="关闭"
          onClick={close}
        >
          <Icon name="x" />
        </button>
      </div>

      {voice === 'none' && (
        <p className="ep-lookup-note" data-testid="speak-unavailable">
          这台机器没有英语朗读语音，可以在「系统设置 → 辅助功能 → 朗读内容」里添加
        </p>
      )}

      {/*
        生词本 1,000 条清理提示（v2.1-M5-4，§8.2）。放在标题行下面：第一眼还是查的那个词。
        在排版流里、不是浮层，不挡下面的词典块；不该提示时整块 hidden、不占位。
      */}
      <VocabCleanupNotice />

      {/*
        ⚠️⚠️ **词典这一块在任何情况下都在这儿。**
        它不在讲解的状态机里：讲解正在生成 / 被取消 / 报错，这一块一个字都不动
        （§5.5 的硬要求 + §5.3e ⑤ 的教训）。
      */}
      {dictLoading && <p className="ep-lookup-note">查词典…</p>}

      {!dictLoading && hasDict && <DictBlock dict={dict} />}

      {/*
        查不到 / 整句：按 §5.3a 做成**正常的下一步**，不是报错样式。
        ⚠️ 整句本来就跳过词典（§5.3），所以它和"查不到"不走同一段文案。
      */}
      {!dictLoading && !hasDict && (
        <p className="ep-lookup-note" data-testid="dict-miss">
          {kind === 'sentence'
            ? '整句交给 AI 解析更合适。'
            : kind === 'phrase'
              ? '词典里没有这个词组，可以让 AI 解释一下。'
              : '词典里没有这个词，可以让 AI 解释一下。'}
        </p>
      )}

      {/* 词典查询自己出错（罕见）。⚠️ 和 AI 的错误块是两回事，别共用一个 testid */}
      {error && (
        <div className="alert inline" data-testid="dict-error" role="alert" data-code={error.code}>
          <p>{error.message}</p>
        </div>
      )}

      <div className="ep-lookup-actions">
        {/*
          ⚠️ **什么都没有的卡片不给收藏**（Xixi 2026-11-03 定）：收了等于往
          复习队列里塞一条空卡。判据是**有没有东西可存**（`canSave`）：
          整句和"词典查不到的词"没有词典内容，但讲解跑完了就可以收藏。
        */}
        {canSave ? (
          <button
            type="button"
            className="ep-btn primary"
            data-testid="lookup-save"
            data-saved={saved}
            data-dict-only={explainNotSaved}
            /* 快照真的会被存下来时挂出来：用例不必靠读按钮文案去推断 */
            data-with-explain={explainSaves}
            disabled={saved || saving}
            onClick={() => void save(videoId)}
          >
            {saved
              ? '已收藏 ✓'
              : saving
                ? '收藏中…'
                : explainNotSaved
                  ? '收藏（仅词典部分）'
                  : '收藏到生词本'}
          </button>
        ) : (
          <span className="ep-lookup-note" data-testid="lookup-save-blocked">
            {kind === 'sentence'
              ? '先让 AI 解析一下再收藏'
              : '词典里没有这个词，先让 AI 解释一下再收藏'}
          </span>
        )}

        {/*
          ⚠️ 「AI 讲解」只在**还没有讲解**时出现。
          讲解已经在屏幕上之后，该点的是讲解块里就近的「取消」/「重新解词」——
          这里再留一个按钮会让人分不清哪个是哪个，还会把已生成的内容冲掉。
        */}
        {explainStatus === 'idle' && (
          <button
            type="button"
            className="ep-btn"
            data-testid="lookup-ai"
            onClick={() => runExplain(false)}
          >
            AI 讲解
          </button>
        )}

        {explainNotSaved && canSave && (
          <span className="ep-lookup-note" data-testid="lookup-save-dict-only">
            {saved ? '讲解没有跟着存下来' : '讲解不会跟着存下来'}
          </span>
        )}
      </div>

      {/*
        没配置 AI 服务：在按钮下面直说，并给出去处（评估报告 E2）。
        以前主按钮就是「AI 解词」，没配置时点它只会得到一条报错。
      */}
      {aiConfigured === false && explainStatus === 'idle' && (
        <span className="ep-lookup-note" data-testid="lookup-ai-hint">
          AI 讲解要先配置 AI 服务。
          <button type="button" className="ep-link" data-testid="lookup-ai-settings" onClick={openSettings}>
            去设置
          </button>
        </span>
      )}

      {/* 讲解：在卡片里往下展开 */}
      <ExplainBlock currentVideoId={videoId} onStart={runExplain} />
    </div>
  )

  if (docked) return card

  /*
    字幕里那一张外面再包一层，由它浮起来（定位、层级都在它身上），它左边 16px 是一条白：
    被盖住的句子如果是当前句，它左边那条 2px 的墨色竖线会从卡片旁边露出来，像是"卡片底下那一句在播"。

    ⚠️ 这条白必须是**真的元素**，不能是卡片的影子：影子不接点击，点在那条白上
    其实点到的是底下被盖住的那一句——双击就播放了一句用户看不见的句子。
    也不能是卡片里的伪元素：卡片自己限高内滚（overflow），伸出卡片的部分会被裁掉。
    TranscriptPanel 把这一层和卡片一样当成"不是句子"，单击、双击都不理。
  */
  return (
    <div ref={floatRef} className="ep-lookup-float" data-testid="lookup-float">
      {card}
    </div>
  )
}
