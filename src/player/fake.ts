import type { PlayerAdapter, PlayerAdapterOptions } from './types'

/**
 * 假播放器：E2E 默认用它。
 *
 * 它按真实时钟推进播放位置，所以"点播放后进度真的在走"这件事是被真验证的，
 * 只是不依赖网络和 YouTube。真实播放由 @live 那条 E2E 负责。
 */

export const FAKE_DURATION_MS = 212_000

export class FakeAdapter implements PlayerAdapter {
  private positionMs = 0
  /** 正在播时的参考时钟原点；null 表示暂停中 */
  private playingSince: number | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly opts: PlayerAdapterOptions) {}

  async load(videoId: string, startMs: number): Promise<void> {
    this.opts.onStatus('loading')
    this.positionMs = Math.min(startMs, FAKE_DURATION_MS)
    this.playingSince = null

    const box = document.createElement('div')
    box.className = 'fake-player'
    box.dataset.testid = 'fake-player'
    box.dataset.videoId = videoId
    box.textContent = `FAKE PLAYER · ${videoId}`
    this.opts.container.replaceChildren(box)

    this.opts.onStatus('ready')
  }

  play(): void {
    if (this.playingSince !== null) return
    /**
     * **播完之后再收到播放指令，从头重播。**
     *
     * 这不是偷懒的近似，是在学真实的 YouTube 播放器：`ENDED` 状态下
     * `playVideo()` 就是把整个视频倒回 0 重放。
     *
     * 原先这里直接 `return`，等于替真实播放器撒了个谎——
     * "播完后按一下「继续」，视频跳回开头重来"这类问题在 E2E 里
     * 永远看不见（2026-10-11 就是这么漏掉一处的）。
     */
    if (this.positionMs >= FAKE_DURATION_MS) this.positionMs = 0
    this.playingSince = Date.now()
    this.opts.onStatus('playing')

    this.timer = setInterval(() => {
      if (this.currentMs() >= FAKE_DURATION_MS) {
        this.positionMs = FAKE_DURATION_MS
        this.stopClock()
        this.opts.onStatus('ended')
      }
    }, 100)
  }

  pause(): void {
    if (this.playingSince === null) return
    this.positionMs = this.currentMs()
    this.stopClock()
    this.opts.onStatus('paused')
  }

  seekTo(ms: number): void {
    const clamped = Math.max(0, Math.min(ms, FAKE_DURATION_MS))
    this.positionMs = clamped
    if (this.playingSince !== null) this.playingSince = Date.now()
  }

  currentMs(): number {
    if (this.playingSince === null) return Math.round(this.positionMs)
    const elapsed = Date.now() - this.playingSince
    return Math.round(Math.min(this.positionMs + elapsed, FAKE_DURATION_MS))
  }

  durationMs(): number {
    return FAKE_DURATION_MS
  }

  destroy(): void {
    this.stopClock()
    this.opts.container.replaceChildren()
  }

  private stopClock(): void {
    this.playingSince = null
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
