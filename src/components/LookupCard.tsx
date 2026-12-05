import { neighborsOf } from '@shared/explain-context'
import type { AiExplainInput, LookupKind } from '@shared/types'
import { DictOnlyBody, SpeakButton } from './CardBody'
import { ExplainBlock } from './ExplainBlock'
import { renderSentence } from './TranscriptPanel'
import { VocabCleanupNotice } from './VocabCleanupNotice'
import { useCaptionsStore } from '../store/captions'
import { useExplainStore } from '../store/explain'
import { useLookupStore } from '../store/lookup'
import { useMaskStore } from '../store/mask'
import { usePlayerStore } from '../store/player'

const KIND_LABEL: Record<LookupKind, string> = {
  word: '单词',
  phrase: '词组',
  sentence: '句子',
}

/**
 * 查词卡片（划词之后弹出来的那张）。
 *
 * 词典正文在 CardBody 里，和生词本回看的那张是**同一个组件**——
 * 各写一份的话，"收藏之后再打开，内容和当时看到的不一样"迟早会发生。
 * 这里只负责查词特有的外壳：词典块、讲解块、收藏。
 * （整张 `CardBody` 仍然在生词本回看和复习页用着——那两处读的是**存下来的**卡片，
 * 含 `senses`；M4-1 换 §7.1 的真骨架时两边要一起改。）
 *
 * ## ⚠️ v2.1-M3-4：讲解不再是这张卡片的一个状态
 *
 * 原来卡片有 `loading` / `error` 两个状态，那其实是**AI 的**状态：
 * AI 一报错，整张卡片变成一个纯错误框，词典那一块整个消失——
 * 和 §5.5「没配 key 时查词完整可用」正好相反（§5.3e ⑤，看截图才发现）。
 *
 * 现在的结构是：**词典块一直在，讲解块追加在它下面**（见 ExplainBlock）。
 * "AI 塌了会不会把词典带下去"不再取决于谁记得写对条件——两者没有共用的状态。
 */
export function LookupCard() {
  const status = useLookupStore((s) => s.status)
  const dict = useLookupStore((s) => s.dict)
  const dictLoading = useLookupStore((s) => s.dictLoading)
  const pending = useLookupStore((s) => s.pending)
  const error = useLookupStore((s) => s.error)
  const saved = useLookupStore((s) => s.saved)
  const saving = useLookupStore((s) => s.saving)
  const save = useLookupStore((s) => s.save)
  const close = useLookupStore((s) => s.close)
  const videoId = usePlayerStore((s) => s.videoId)
  const videoTitle = useCaptionsStore((s) => s.title)

  const explainStatus = useExplainStore((s) => s.status)
  const explainText = useExplainStore((s) => s.text)
  const startExplain = useExplainStore((s) => s.start)

  /**
   * 遮盖开着时，卡片上那行「原句」里**仍被遮的词也要盖住**（§4B.4 的延伸）。
   *
   * 没有这一步的话，遮盖的意义就被查词绕过去了：查一个没被遮的词，
   * 弹出来的原句会把同一句里所有答案原样印出来。
   *
   * 关键是**只盖显示**：送给模型的 context、存进生词本的 context
   * 都还是完整句子（模型要靠完整上下文消歧 `bank` 是银行还是河岸，
   * 生词本里也该是完整的）。生词本页回看时不传这个渲染器，照常全显示。
   *
   * 用的是全文面板**同一个** renderSentence + 同一个种子和句号，
   * 所以卡片上挖的洞和屏幕上那一句**一模一样**——各算一套的话，
   * 卡片会漏出屏幕上正遮着的词，而那正是要防的事。
   */
  const maskMode = useMaskStore((s) => s.mode)
  const maskRatio = useMaskStore((s) => s.ratio)
  const maskSeed = useMaskStore((s) => s.seed)
  const revealed = useMaskStore((s) => s.revealed)
  const contextIndex = useLookupStore((s) => s.contextIndex)
  /**
   * 原句那一句要是**已经揭开了**，卡片上也跟着完整显示——
   * 不然会出现"全文里这句开着、卡片里还盖着"这种对不上的状态。
   */
  const masking =
    contextIndex >= 0 &&
    (maskMode === 'all' || (maskMode === 'reveal' && !revealed.has(contextIndex)))

  if (status === 'idle') return null

  const headTerm = pending?.term ?? null
  const headKind = pending?.kind ?? null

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
    <aside className="lookup-card" data-testid="lookup-card" data-status={status}>
      <header className="lookup-head">
        {/* 句子太长，标题位放不下也读不清——正文里用「原句」单独一块给它 */}
        <h2 data-testid="lookup-term">{headTerm ?? '查词中…'}</h2>
        {headKind && (
          <span className="badge" data-testid="lookup-kind">
            {KIND_LABEL[headKind]}
          </span>
        )}
        <button type="button" className="badge" data-testid="lookup-close" onClick={close}>
          关闭
        </button>
      </header>

      {/*
        生词本 1,000 条清理提示（v2.1-M5-4，§8.2）。放在标题行下面：打开弹窗第一眼还是查的那个词。
        在排版流里、不是浮层，不挡下面的词典块；不该提示时整块 hidden、不占位。
      */}
      <VocabCleanupNotice />

      <div className="lookup-body">
        {/*
          ⚠️⚠️ **词典这一块在任何情况下都在这儿。**
          它不在讲解的状态机里：讲解正在生成 / 被取消 / 报错，这一块一个字都不动
          （§5.5 的硬要求 + §5.3e ⑤ 的教训）。
        */}
        {dictLoading && <p className="placeholder">查词典…</p>}

        {!dictLoading && dict && dict.entries.length > 0 && (
          <DictOnlyBody
            dict={dict}
            context={pending?.context ?? null}
            renderContext={
              masking
                ? (text) => renderSentence(text, contextIndex, maskSeed, maskRatio)
                : undefined
            }
          />
        )}

        {/*
          查不到 / 整句：按 §5.3a 做成**正常的下一步**，不是报错样式。
          不用 ⚠️ / ✗ / 红色 / "失败"这一套。
          ⚠️ 整句本来就跳过词典（§5.3），所以它和"查不到"走同一段文案是不对的，
          分开写。
        */}
        {!dictLoading && (!dict || dict.entries.length === 0) && (
          <p className="muted" data-testid="dict-miss">
            {pending?.kind === 'sentence'
              ? '整句交给 AI 解析更合适。'
              : pending?.kind === 'phrase'
                ? '词典里没有这个词组，可以让 AI 解释一下。'
                : '词典里没有这个词，可以让 AI 解释一下。'}
          </p>
        )}

        {/* ⚠️ 查不到的词**照样能听发音** —— 朗读不依赖词典 */}
        {!dictLoading &&
          pending &&
          pending.kind !== 'sentence' &&
          (!dict || dict.entries.length === 0) && (
            <p className="pron">
              <SpeakButton text={pending.term} />
            </p>
          )}

        {/*
          整句还没解析时也要能朗读 —— 这是影子跟读应用，整句朗读就是练习本身，
          而且它不依赖词典（§5.4）。词那一侧的朗读按钮在 DictOnlyBody 里。
        */}
        {pending?.kind === 'sentence' && (
          <p className="pron">
            <SpeakButton text={pending.term} label="朗读整句" />
          </p>
        )}

        {/* 词典查询自己出错（罕见）。⚠️ 和 AI 的错误块是两回事，别共用一个 testid */}
        {error && (
          <div className="alert inline" data-testid="dict-error" role="alert" data-code={error.code}>
            <p>{error.message}</p>
          </div>
        )}

        {/* 讲解：追加在词典内容下面的一块 */}
        <ExplainBlock currentVideoId={videoId} onStart={runExplain} />

        <footer className="lookup-foot">
          {/*
            ⚠️ 「AI 解词」只在**还没有讲解**时出现。
            讲解已经在屏幕上之后，该点的是讲解块里就近的「取消」/「重新解词」——
            footer 里再留一个按钮会让人分不清哪个是哪个，还会把已生成的内容冲掉。
          */}
          {explainStatus === 'idle' && (
            <button type="button" data-testid="lookup-ai" onClick={() => runExplain(false)}>
              AI 解词
            </button>
          )}

          {/*
            ⚠️ **什么都没有的卡片不给收藏**（Xixi 2026-11-03 定）：收了等于往
            复习队列里塞一条空卡，复习时什么都显示不出来。提示就近放在 AI 按钮旁边。

            v2.1-M3-5 起判据从"是不是整句"改成**有没有东西可存**（`canSave`）：
            整句和"词典查不到的词"本来就没有词典内容，但只要讲解跑完了，
            它们就和别的词一样可以收藏——M3-4 期间一律收不了是临时的代价。
          */}
          {canSave ? (
            <button
              type="button"
              className="ghost"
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
            <span className="muted" data-testid="lookup-save-blocked">
              {pending?.kind === 'sentence'
                ? '先让 AI 解析一下再收藏'
                : '词典里没有这个词，先让 AI 解释一下再收藏'}
            </span>
          )}

          {explainNotSaved && canSave && (
            <span className="muted" data-testid="lookup-save-dict-only">
              {saved ? '讲解没有跟着存下来' : '讲解不会跟着存下来'}
            </span>
          )}
        </footer>
      </div>
    </aside>
  )
}
