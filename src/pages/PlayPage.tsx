import { useCallback, useEffect, useRef, useState } from 'react'
import { DictSearch } from '../components/DictSearch'
import { LookupCard } from '../components/LookupCard'
import { MaskControls } from '../components/MaskControls'
import { PlayerControls, ShadowControls, WatchFirstBar } from '../components/PlayerControls'
import { SelfCheck } from '../components/SelfCheck'
import { StarterVideos } from '../components/StarterVideos'
import { TranscriptPanel } from '../components/TranscriptPanel'
import { RecentVideos } from '../components/VideoLibrary'
import { findUnitByText } from '@shared/transcript'
import { parseVideoId } from '@shared/youtube'
import { useCaptionsStore } from '../store/captions'
import { useMaskStore } from '../store/mask'
import { usePlayerStore } from '../store/player'
import { useVideosStore } from '../store/videos'
import { useVocabStore } from '../store/vocab'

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
  const urlRef = useRef<HTMLInputElement>(null)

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
   * **加载一个视频的唯一入口。** 首屏的「加载」、「最近练过」里点标题、
   * 「从这些开始」的卡片、生词本「回到原句」四条路全走它。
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
   * 回到首屏：停播、放掉麦克风、清空全文和 URL 栏。
   * 调用方是「换一个视频」（字幕栏的头、以及字幕还没好时的那一栏）。
   *
   * **不销毁任何已缓存的东西**：字幕缓存、录音、生词都在库里原样留着，
   * 回头从「最近练过」点开还是秒开。收掉的只是屏幕上这一个播放器。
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

  /**
   * 首屏一出来，光标就落在链接输入框里（评估报告 A2）：这一屏要做的只有一件事——贴链接。
   * 回到首屏（「换一个视频」）时同样落回去。
   */
  const atHome = videoId === null
  useEffect(() => {
    if (atHome) urlRef.current?.focus()
  }, [atHome])

  const captionsReady = captionsStatus === 'ready' && units.length > 0

  return (
    <main
      className="page play-page"
      data-testid="play-page"
      data-ready={checkDone}
      data-view={atHome ? 'home' : captionsReady ? 'shadow' : 'loading'}
    >
      {/*
        「跟读」页有两个视图（v2.2）：**首屏**和**播放视图**。

        原来是三列常驻（视频库 / 视频 / 字幕），没加载视频时三列各自画一个空状态。
        现在没视频时整页只回答一个问题——"练哪个"：贴链接、接着练上次的、或者挑一个推荐的。

        ⚠️ 两个视图**都一直挂着**，用 `hidden` 切换，不用条件渲染：
          · 播放器的挂载点在播放视图里，`load()` 被调用的那一刻它必须已经在 DOM 里；
          · 首屏的输入框、最近练过的列表切回来时不该重新挂载一遍。
      */}
      <div className="ep-home" data-testid="home" hidden={!atHome}>
        <div className="ep-home-top">
          <section className="ep-start" aria-label="开始">
            <span className="ep-label">开始</span>
            <h1 className="ep-start-title" data-testid="hero">
              贴一个 YouTube 链接，开始跟读
            </h1>
            {/*
              第二句是在回答"去哪找合适的视频"：人工字幕的视频断句才准，
              而这件事要等加载完才看得出来，所以提前说。
            */}
            <p className="ep-start-lead">
              选有人工字幕的视频，句子切得更准。在 YouTube 搜索结果的「筛选」里勾选「字幕」就能找到。
            </p>
            <form className="ep-url" onSubmit={submit}>
              <input
                ref={urlRef}
                type="text"
                className="ep-url-input"
                data-testid="url-input"
                placeholder="https://www.youtube.com/watch?v=..."
                aria-label="YouTube 链接"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              {/* 这一屏唯一的主要按钮 */}
              <button
                type="submit"
                className="ep-btn primary ep-url-go"
                data-testid="load-button"
                disabled={url.trim() === ''}
              >
                加载
              </button>
            </form>
            {/* 链接不像 YouTube 的：视频没加载起来，人还在首屏，所以错误也说在这儿 */}
            {atHome && error && (
              <p className="alert" data-testid="player-error" role="alert">
                {error}
              </p>
            )}
          </section>

          <RecentVideos onOpen={(target) => void openVideo(target)} />
        </div>

        <StarterVideos onOpen={(target) => void openVideo(target)} />

        {/*
          自检条在首屏最底下——它是排查用的，不进设计稿的视觉范围，
          但**必须留在 DOM 里**（skeleton.spec 有三条用例盯着它）。打包版里它是藏着的。
          放在首屏而不是整页底部：播放视图要把高度全留给视频和跟读控制。
        */}
        <SelfCheck onReady={onCheckReady} />
      </div>

      <div className="ep-play" data-testid="play-body" hidden={atHome}>
        <div className="ep-play-main" data-testid="play-main">
          {!atHome && error && (
            <p className="alert" data-testid="player-error" role="alert">
              {error}
            </p>
          )}

          <section
            className="ep-stage-wrap"
            data-testid="player-status"
            data-status={status}
            data-video-id={videoId ?? ''}
          >
            <div className="stage ep-stage" data-testid="player-stage">
              {/*
                播放器挂载点必须是 React 永远不放子节点的空节点。
                之前把适配器直接挂在 .stage 上，适配器 replaceChildren 抹掉了
                React 渲染的占位 <p>，React 再去移除它就抛 removeChild 把整页搞崩。
                命令式 DOM 和 React 不能共管同一个父节点。
              */}
              <div className="mount" ref={stageRef} />
            </div>
          </section>

          {/*
            视频正下方：字幕没好之前是「先看一遍」，好了之后换成跟读控制。
            跟读时眼睛在视频和字幕之间来回，要按的键就该在视频下面，而不是右上角。
          */}
          {captionsReady ? (
            <>
              <ShadowControls />
              <PlayerControls />
            </>
          ) : (
            <WatchFirstBar waiting={captionsStatus === 'loading'} />
          )}
        </div>

        <aside className="ep-play-side" data-testid="transcript-col">
          {captionsReady && (
            <div className="transcript-tools">
              <MaskControls />
            </div>
          )}
          <TranscriptPanel onChangeVideo={resetToIdle} />
          {captionsReady && (
            <div className="lookup-dock" data-testid="lookup-dock">
              <DictSearch />
              <LookupCard />
            </div>
          )}
        </aside>
      </div>
    </main>
  )
}
