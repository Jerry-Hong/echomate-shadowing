import { useEffect, useRef, useState } from 'react'
import { neighborsOf } from '@shared/explain-context'
import type { AiExplainInput, LookupKind } from '@shared/types'
import { DictBlock, SpeakIconButton, dictIpa, showsPron, wrapIpa } from './CardBody'
import { ExplainBlock } from './ExplainBlock'
import { VocabCleanupNotice } from './VocabCleanupNotice'
import { useCaptionsStore } from '../store/captions'
import { useExplainStore } from '../store/explain'
import { useLookupStore } from '../store/lookup'
import { usePlayerStore } from '../store/player'
import { useSpeechStore } from '../store/speech'
import { useUiStore } from '../store/ui'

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
 * **紧贴在被查的那一句下面**，在字幕流里（`docked={false}`，由 TranscriptPanel 摆放）。
 * v2.1 它在另一列的最底下，离划词的位置七百多像素，「收藏」按钮在窗口外面
 * （评估报告 E2）。搜索框里查的词不来自任何一句，卡片就显示在搜索框上方
 * （`docked={true}`，由 PlayPage 摆放）。两处是同一个组件、同一份状态，
 * 同一时刻只有一处会画出来。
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
   * 卡片出现（或换了一个词）时，保证它整张都在字幕栏的可视区里：
   * 点的是可视区最底下那一句时，卡片会长在看不见的地方，「收藏」又到窗口外面去了。
   * `nearest`：已经看得全就一动不动。释义到了、讲解开始了卡片会变高，那时再对一次。
   */
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [open, term, contextIndex, dictLoading, aiConfigured, explainStatus])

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

  return (
    <div
      ref={ref}
      className="ep-lookup"
      role="dialog"
      aria-label={kind === 'sentence' ? '这一句的查词结果' : `${term} 的词典释义`}
      data-testid="lookup-card"
      data-status={status}
      data-docked={docked}
      /* 配没配 AI 服务，问到了才有值（'' = 还在问） */
      data-ai-configured={aiConfigured ?? ''}
    >
      <div className="ep-lookup-head">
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
        <span className="ep-lookup-gap" />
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
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M3 3l8 8M11 3l-8 8" />
          </svg>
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
}
