import { FakeAdapter } from './fake'
import type { PlayerAdapter, PlayerAdapterOptions } from './types'
import { YouTubeAdapter } from './youtube'

/**
 * 选哪个播放器实现。
 * 假播放器只在主进程用 SHADOW_FAKE_PLAYER=1 启动时才可能被选中，
 * 正常启动的应用永远走真实 YouTube。
 */
export function createAdapter(opts: PlayerAdapterOptions): PlayerAdapter {
  return window.api.fakePlayer ? new FakeAdapter(opts) : new YouTubeAdapter(opts)
}
