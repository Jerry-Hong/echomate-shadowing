import type { Api } from '../electron/preload'

declare global {
  interface Window {
    api: Api
    /** YouTube IFrame API 注入的全局对象；脚本加载完成前是 undefined */
    YT?: typeof YT
    /** iframe_api 加载完成后回调这个全局函数 */
    onYouTubeIframeAPIReady?: () => void
  }
}

export {}
