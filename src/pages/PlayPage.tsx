import { useCallback, useEffect, useRef, useState } from 'react'
import { DictSearch } from '../components/DictSearch'
import { LookupCard } from '../components/LookupCard'
import { MaskControls } from '../components/MaskControls'
import { PlayerControls, ShadowControls } from '../components/PlayerControls'
import { SelfCheck } from '../components/SelfCheck'
import { TranscriptPanel } from '../components/TranscriptPanel'
import { VideoLibrary } from '../components/VideoLibrary'
import { YtDlpNotice } from '../components/YtDlpNotice'
import { findUnitByText } from '@shared/transcript'
import { parseVideoId } from '@shared/youtube'
import { useCaptionsStore } from '../store/captions'
import { useMaskStore } from '../store/mask'
import { usePlayerStore } from '../store/player'
import { useUiStore } from '../store/ui'
import { useVideosStore } from '../store/videos'
import { useVocabStore } from '../store/vocab'

const STATUS_LABEL: Record<string, string> = {
  idle: '等待链接',
  loading: '加载中…',
  ready: '就绪',
  playing: '播放中',
  paused: '已暂停',
  ended: '已播完',
  error: '出错了',
}

/**
 * 两个链接是不是同一个视频。按视频 id 比（`watch?v=` / `youtu.be/` / 带 `&t=` 都算同一个）；
 * 解析不出 id 的就比去掉首尾空白后的原文——那种链接主进程会直接回 BAD_URL，重复了也不联网。
 */
function sameVideo(a: string, b: string): boolean {
  const idA = parseVideoId(a)
  const idB = parseVideoId(b)
  if (idA && idB) return idA === idB
  return a.trim() === b.trim()
}

export function PlayPage() {
  const [url, setUrl] = useState('')
  const [checkDone, setCheckDone] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)

  const videoId = usePlayerStore((s) => s.videoId)
  const status = usePlayerStore((s) => s.status)
  const error = usePlayerStore((s) => s.error)
  const load = usePlayerStore((s) => s.load)
  const teardown = usePlayerStore((s) => s.teardown)
  const fetchCaptions = useCaptionsStore((s) => s.fetch)

  // 生词本点「回到原句」时留下的便条（见 store/vocab 的 JumpTarget）
  const jump = useVocabStore((s) => s.jump)
  const clearJump = useVocabStore((s) => s.clearJump)
  const units = useCaptionsStore((s) => s.units)
  const captionsStatus = useCaptionsStore((s) => s.status)

  const loadShadowConfig = usePlayerStore((s) => s.loadShadowConfig)
  const loadMaskConfig = useMaskStore((s) => s.load)

  useEffect(() => teardown, [teardown])

  // 存好的遮盖模式与比例要在第一帧字幕出来之前就位，
  // 否则用户上次选的「始终遮盖」会先闪一下完整字幕再盖上
  useEffect(() => {
    void loadMaskConfig()
  }, [loadMaskConfig])

  // 存好的跟读配置（自动跟读 + 录音 + 断句指纹）要在用户开跟读之前就位。
  // **只读配置，不碰麦克风**——权限弹窗必须由用户点「自动跟读」/「跟读录音」触发，
  // 不能应用一起来就弹。它顺带读一次录音占用（§6.7 启动时的那次判定）。
  useEffect(() => {
    void loadShadowConfig()
  }, [loadShadowConfig])

  /**
   * **加载一个视频的唯一入口。** URL 栏的「加载」、视频库里点标题、
   * 生词本「回到原句」三条路全走它。
   *
   * 为什么非得是一个函数：跟读 / 麦克风的重置全由 `load()` 内部负责
   * （销毁旧 adapter、停 ticker、清 shadowIndex / pausedForShadow / stickyUnit、
   * 再 syncVad 把麦收掉）。各写一套的话迟早变成"从 URL 栏换视频好好的、
   * 从列表换就残留上一句的跟读状态"——而那种不一致很难看出原因。
   *
   * 播放和抓字幕并行：即使视频禁止嵌入播放，字幕照样能抓到。
   */
  const openVideo = useCallback(
    async (target: string) => {
      /*
        加载中再点同一个视频 → **直接忽略**（v2.1-M7-5b，BACKLOG #77）。

        M7-7 真机上 Xixi 在等 yt-dlp 下载时点了两次「加载」，vlog 被抓了两遍——
        每多一次就是多一簇 YouTube 请求（协作规则 2 的 429 风险），播放器也被重建一次。
        放在这里而不是按钮上：URL 栏（按钮 / 回车）、视频库、「回到原句」三个入口一处管住，
        界面一点不变。不用"加载中禁用按钮"：那样 A 慢的时候就打不开 B 了。

        只在**同一个视频、而且字幕正在加载**时生效；加载完再点照旧重新打开。代价三条：
          ① 同一个视频卡住时（yt-dlp 最长 120 秒超时）要等它结束才能再点；
          ② 加载中再贴同一个视频带 `&t=30` 的链接会被忽略（起始时间丢掉）；
          ③ 「A → B → 马上又回 A」时，A 的第一个请求可能还在主进程里，会再抓一次——
             这里只管连点，不管这种情况。
      */
      const cur = useCaptionsStore.getState()
      if (cur.status === 'loading' && sameVideo(cur.url, target)) return

      setUrl(target)
      if (stageRef.current) void load(target, stageRef.current)
      await fetchCaptions(target)
      // §4A.3 的第二个刷新时机：加载完一个视频。放在 await 之后，
      // 否则读到的 last_opened_at 还是上一次的，列表顺序会慢一拍
      await useVideosStore.getState().load()
    },
    [load, fetchCaptions],
  )

  /**
   * 回到"等待链接"：停播、放掉麦克风、清空全文和 URL 栏。
   * 现在只有一个调用方——视频库删掉了正在播的那个视频（§4A.1）。
   *
   * 全是现成的 store 动作，没有新路径。多出来的那句 `setShadowMode(false)`
   * 是必须的：`teardown()` 会把 VAD 引擎拆掉并把 vadStatus 置回 'off'，
   * 但它**不动 shadowMode**（它本来是给页面卸载用的）。不补这一句的话，
   * 删掉正在播的视频 → 加载新视频时 shadowMode 仍是 true →
   * `setShadowMode` 不会被调用 → `ensureEngine()` 永远没人触发 →
   * **自动跟读静默地不工作**，而界面上看不出任何异常。
   */
  const resetToIdle = useCallback(() => {
    const player = usePlayerStore.getState()
    player.teardown()
    player.setShadowMode(false)
    useCaptionsStore.getState().reset()
    setUrl('')
  }, [])

  /**
   * 「回到原句」第一步：把目标视频加载起来。
   *
   * 已经在放这个视频就什么都不做——重新 load 会把播放器整个重建，
   * 从生词本跳回自己正在看的那一句反而先黑一下屏。
   */
  useEffect(() => {
    if (!jump) return
    const target = `https://www.youtube.com/watch?v=${jump.videoId}`
    if (usePlayerStore.getState().videoId === jump.videoId) {
      setUrl(target)
      return
    }
    void openVideo(target)
  }, [jump, openVideo])

  /**
   * 第二步：字幕就绪后再定位到那一句。
   *
   * 必须等字幕——点的那一刻 units 基本必然是空的（字幕是异步抓的），
   * 这时候去找只会找不到，然后默默跳到开头。
   */
  useEffect(() => {
    if (!jump || captionsStatus !== 'ready') return

    const index = findUnitByText(units, jump.needle)
    // 找不到也要把便条撕掉，否则它会一直挂在那儿，
    // 下次换个视频时又被这段逻辑重新消费一遍。
    if (index >= 0) usePlayerStore.getState().playUnit(index)
    clearJump()
  }, [jump, captionsStatus, units, clearJump])

  // 空格键：跟读停在句末时是"继续下一句"，其余情况是普通播放/暂停。
  // 在输入框里打字时不抢键。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return
      // 设置浮层开着：空格是给浮层里的按钮用的，不能让底下的视频跟着播 / 停
      if (useUiStore.getState().settingsOpen) return
      const el = document.activeElement
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return

      const s = usePlayerStore.getState()
      if (!s.videoId) return
      e.preventDefault()

      if (s.shadowMode && s.pausedForShadow) s.shadowContinue()
      else s.toggle()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    void openVideo(url)
  }

  const onCheckReady = useCallback(() => setCheckDone(true), [])

  return (
    <main className="page play-page" data-testid="play-page" data-ready={checkDone}>
      {/*
        原来这儿有个「影子跟读」大标题和一个「设置」按钮。v2-M5 第 2 步都删了：
        标题的位置被顶栏左上角的 EchoMate 接管，设置入口挪到了顶栏右侧
        （三个页面都点得到），面板本身挂在 App 那一层。
      */}

      {/*
        三列（v2-M5 §7.1 第 1 条）：视频库 220 / 中列 flex:1 / 字幕列 460 固定。
        整块**只在播放页**（§4A.1），切到生词本 / 复习时被 hidden 掉。

        三列之间不留间隙，用 1px 竖线分开（视频库 border-right、字幕列
        border-left）——交接包的要求，中列透出 --bg、两侧是白面板。
      */}
      <div className="play-body" data-testid="play-body">
        <VideoLibrary onOpen={(target) => void openVideo(target)} onCurrentRemoved={resetToIdle} />

        <div className="play-main" data-testid="play-main" data-empty={!videoId}>
          {/*
            首屏的大标题（v2.2）。**只在没加载视频时出现**：这时候用户要做的只有一件事——
            贴链接。原来首屏最显眼的是顶栏的「开始学习」，而它只启动计时。
            第二句是在回答"去哪找合适的视频"：人工字幕的视频断句才准，
            而这件事要等加载完才看得出来，所以提前说。
          */}
          {!videoId && (
            <div className="hero" data-testid="hero">
              <h1>贴一个 YouTube 链接，开始跟读</h1>
              <p>
                选有人工字幕的视频，句子切得更准。在 YouTube 搜索结果的「筛选」里勾选「字幕」就能找到。
              </p>
            </div>
          )}

          <form className="url-bar" onSubmit={submit}>
            <input
              type="text"
              className="url-input"
              data-testid="url-input"
              placeholder="粘贴 YouTube 链接，例如 https://www.youtube.com/watch?v=..."
              aria-label="YouTube 链接"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <button type="submit" data-testid="load-button" disabled={url.trim() === ''}>
              加载
            </button>
          </form>

          {error && (
            <p className="alert" data-testid="player-error" role="alert">
              {error}
            </p>
          )}

          {/*
            yt-dlp 首次下载的进度与失败（v2.1-M1 §4.4）。
            放在布局流里、url 栏正下面——用户刚贴完链接就在这儿等着。
          */}
          <YtDlpNotice />

          <section
            className="stage-wrap"
            data-testid="player-status"
            data-status={status}
            data-video-id={videoId ?? ''}
          >
            {/*
              没加载视频时是个**虚线空框**（交接包 §5）：1px dashed + 下沉底色 +
              两行字。实心块看起来像"视频加载失败了"，虚线框才读得出
              "这儿将来会有东西"。有视频时这些样式全部撤掉——
              `data-empty` 一个属性管住，播放器挂上来之后不留任何残留边框。
            */}
            <div className="stage" data-testid="player-stage" data-empty={!videoId}>
              {!videoId && (
                <div className="stage-empty" data-testid="stage-empty">
                  <p className="stage-empty-title">粘贴链接后在这里播放</p>
                  <p className="stage-empty-hint">不下载视频，只抓字幕</p>
                </div>
              )}
              {/*
                播放器挂载点必须是 React 永远不放子节点的空节点。
                之前把适配器直接挂在 .stage 上，适配器 replaceChildren 抹掉了
                React 渲染的占位 <p>，React 再去移除它就抛 removeChild 把整页搞崩。
                命令式 DOM 和 React 不能共管同一个父节点。
              */}
              <div className="mount" ref={stageRef} />
            </div>
            <p className="status-line">
              <span data-testid="status-label">{STATUS_LABEL[status] ?? status}</span>
              {videoId && <span className="vid"> · {videoId}</span>}
            </p>
          </section>

          {/*
            播放条**一直画出来**（交接包 §5 / 01 号状态：没视频时整条压暗、
            全部禁用）。原来是 `videoId && <PlayerControls/>`，整条不渲染——
            空状态下中列只剩一个空框，用户看不出这应用长什么样、有哪些操作。

            "压暗 + 禁用"而不是"藏起来"也有一条实际好处：禁用态是**看得见的
            不可用**，而消失是"这功能不存在"。两者对用户是不同的意思。

            ⚠️ 禁用不能只靠 CSS：按钮自己 `disabled`、输入框 `disabled`，
            点了在 DOM 层面就到不了 onClick。`.controls[data-empty]` 的
            opacity 只是让人看出来，不承担拦截。
          */}
          {/*
            跟读控制**紧贴在视频下面**（v2.2，原来在右列顶上）。
            跟读时眼睛在视频和字幕之间来回，手要按的「继续」「重复本句」却在右上角，
            三处来回看。放到视频正下方之后，"听"和"接下来按什么"在同一处。
            它排在普通播放条**上面**：开着跟读时，要用的是它，不是进度条。
          */}
          <ShadowControls />

          <PlayerControls />


          {/*
            自检条留在中列最底下——它是排查用的，不进设计稿的视觉范围，
            但**必须留在 DOM 里**（skeleton.spec 有三条用例盯着它）。
          */}
          <SelfCheck onReady={onCheckReady} />
        </div>

        {/*
          右列：字幕列。固定 460px、不做拖拽调宽（§7.2）。

          这一步只把跟读条、遮盖控件、全文整体搬进来，**它们内部还是旧样子**
          （跟读卡片、遮盖分段控件、「更多…」浮层是下一步的事）。
          所以这一列现在看起来挤，是预期中的中间状态。
        */}
        <aside className="transcript-col" data-testid="transcript-col">
          {/*
            ⚠️ 这三样**没加载视频时也渲染**（交接包 01 号状态）。

            v2-M4 之前是 `{videoId && ...}`，于是没视频时整个右列是一片空白——
            用户看不出这一列是干什么的，也看不出"加载之后会有什么"。
            现在它们各自有空状态：卡片说"加载视频后可以开启跟读"、
            遮盖那一行置灰、字幕区正中告诉你这里会显示什么。
          */}
          <div className="transcript-tools">
            <MaskControls />
          </div>
          <TranscriptPanel />
          {/*
            查词在字幕列的底部（v2.2，原来在中列最底下）。
            划词发生在这一列，结果也在这一列：原来结果出现在另一列的最下面，
            排在视频、播放条之后，1440×880 的窗口里「收藏」按钮在可视区域之外。
            它自己限高、自己滚，查词结果再长也不会把字幕挤没。
            搜索框在卡片**上面**：它是"发起一次查词"的入口，卡片是结果。
          */}
          <div className="lookup-dock" data-testid="lookup-dock">
            <DictSearch />
            <LookupCard />
          </div>
        </aside>
      </div>
    </main>
  )
}
