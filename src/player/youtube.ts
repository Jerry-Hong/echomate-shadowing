import type { PlayerAdapter, PlayerAdapterOptions, PlayerStatus } from './types'

/** 真实实现：YouTube IFrame Player API（不下载视频，TDD §1） */

const API_SRC = 'https://www.youtube.com/iframe_api'

let apiPromise: Promise<void> | null = null

/** iframe_api 全局只能装一次；并发调用共用同一个 Promise */
function loadIframeApi(): Promise<void> {
  if (apiPromise) return apiPromise

  apiPromise = new Promise<void>((resolve, reject) => {
    if (window.YT?.Player) {
      resolve()
      return
    }

    const timer = setTimeout(
      () => reject(new Error('加载 YouTube IFrame API 超时，检查网络连接')),
      15_000,
    )

    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timer)
      prev?.()
      resolve()
    }

    const script = document.createElement('script')
    script.src = API_SRC
    script.async = true
    script.onerror = () => {
      clearTimeout(timer)
      // 十有八九是 CSP 没放行 www.youtube.com / s.ytimg.com
      reject(new Error('无法加载 YouTube IFrame API（检查网络或 CSP 配置）'))
    }
    document.head.appendChild(script)
  }).catch((e: unknown) => {
    // 失败不要缓存，否则恢复网络后永远重试不了
    apiPromise = null
    throw e
  })

  return apiPromise
}

/** YouTube 的错误码转成人能看懂的话（TDD §10：禁止嵌入要给明确提示） */
function describeError(code: number): string {
  switch (code) {
    case 2:
      return '视频 ID 无效'
    case 5:
      return '该视频无法用 HTML5 播放器播放'
    case 100:
      return '视频不存在或已被删除'
    case 101:
    case 150:
      return '该视频的作者禁止在外部网站嵌入播放，换一个视频试试'
    default:
      return `播放器错误（代码 ${code}）`
  }
}

export class YouTubeAdapter implements PlayerAdapter {
  private player: YT.Player | null = null
  private destroyed = false
  /** 就绪之前要的速度先记着，就绪后补上 */
  private wantedRate: number | null = null
  /**
   * 这个视频上已经把 YouTube 自带的字幕关过一次了没有。
   *
   * 应用右边有自己的字幕栏（还能遮盖），视频上再叠一层字幕既重复又会把遮盖的词露出来。
   * YouTube 会按用户账号 / 上次的选择自动开字幕，嵌入参数关不掉，只能等字幕模块
   * 加载出来（onApiChange）再卸掉。每个视频只关一次：之后用户自己点「CC」打开，不再跟他抢。
   */
  private captionsOff = false

  private turnOffCaptions(): void {
    if (this.captionsOff) return
    // unloadModule / getOptions 不在公开类型里，但 IFrame API 一直有
    const p = this.player as unknown as {
      getOptions?: () => string[]
      unloadModule?: (name: string) => void
    } | null
    try {
      if (!p?.getOptions?.().includes('captions')) return
      p.unloadModule?.('captions')
      this.captionsOff = true
    } catch {
      // 关不掉只是多一层字幕，不值得让播放出错
    }
  }

  constructor(private readonly opts: PlayerAdapterOptions) {}

  async load(videoId: string, startMs: number): Promise<void> {
    this.opts.onStatus('loading')
    await loadIframeApi()
    if (this.destroyed) return

    // 换视频时复用已有 player，避免重建 iframe 的闪烁
    if (this.player) {
      this.captionsOff = false
      this.player.loadVideoById({ videoId, startSeconds: startMs / 1000 })
      return
    }

    const mount = document.createElement('div')
    this.opts.container.replaceChildren(mount)

    await new Promise<void>((resolve, reject) => {
      this.player = new window.YT.Player(mount, {
        videoId,
        playerVars: {
          /*
            播放和进度用 YouTube 原生控件（播放键、进度条、音量、字幕、全屏），
            应用自己不再画播放条。用户会绕过应用直接操作播放器，
            跟读怎么接上见 store/player.ts。
            键盘仍然关着（disablekb）：空格、方向键这些是应用的快捷键，
            不能在焦点落进 iframe 时被播放器另作解释。
          */
          controls: 1,
          // 0 = 不主动开字幕（用户账号里设了"总是显示字幕"时仍会开，那种靠 turnOffCaptions 关）
          cc_load_policy: 0,
          disablekb: 1,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          start: Math.floor(startMs / 1000),
        },
        events: {
          onReady: () => {
            if (this.wantedRate !== null) this.player?.setPlaybackRate(this.wantedRate)
            this.opts.onStatus('ready')
            resolve()
          },
          onStateChange: (e) => this.opts.onStatus(mapState(e.data)),
          // 字幕模块加载出来时会报一次：趁这时把自带字幕关掉（见 turnOffCaptions）
          onApiChange: () => this.turnOffCaptions(),
          // 我们自己设的、用户在原生齿轮里选的，都从这里报上来
          onPlaybackRateChange: (e) => this.opts.onRate(e.data),
          onError: (e) => {
            const message = describeError(e.data)
            this.opts.onStatus('error')
            this.opts.onError(message)
            reject(new Error(message))
          },
        },
      })
    })
  }

  play(): void {
    this.player?.playVideo()
  }

  pause(): void {
    this.player?.pauseVideo()
  }

  seekTo(ms: number): void {
    this.player?.seekTo(ms / 1000, true)
  }

  currentMs(): number {
    const s = this.player?.getCurrentTime?.() ?? 0
    return Number.isFinite(s) ? Math.round(s * 1000) : 0
  }

  durationMs(): number {
    const s = this.player?.getDuration?.() ?? 0
    return Number.isFinite(s) ? Math.round(s * 1000) : 0
  }

  setRate(rate: number): void {
    this.wantedRate = rate
    // 就绪之前 player 对象已经在了，但方法还没挂上
    this.player?.setPlaybackRate?.(rate)
  }

  destroy(): void {
    this.destroyed = true
    this.player?.destroy()
    this.player = null
  }
}

function mapState(state: number): PlayerStatus {
  switch (state) {
    case window.YT.PlayerState.PLAYING:
      return 'playing'
    case window.YT.PlayerState.PAUSED:
      return 'paused'
    case window.YT.PlayerState.ENDED:
      return 'ended'
    case window.YT.PlayerState.BUFFERING:
      return 'loading'
    default:
      return 'ready'
  }
}
