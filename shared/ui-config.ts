import type { UiConfig } from './types'

/**
 * 界面状态里**需要记住**的那一点点（v2-M5 §7.3）。
 *
 * 目前只有一个：视频库是不是被手动收起了。
 *
 * ⚠️ **只存"手动收起"，不存"自动收起"。**
 * 窗口宽度在 1100–1280 之间时视频库会自动收成窄条（交接包），那是一个
 * **从窗口宽度推出来的**状态，不该落库——存了的话，把窗口拖窄一次就等于
 * 替用户改掉了他的偏好，再拖宽回来视频库还是收着的，而他从没点过收起。
 * 同理，窄窗口下临时展开（浮在中列上面那一下）也不存。
 *
 * 为什么进 settings 表而不是 localStorage：这个项目所有配置都在 SQLite 里，
 * 多一个存储位置就多一处"为什么这台机器上是收起的"查不到。
 */
export const DEFAULT_UI_CONFIG: UiConfig = {
  // 默认展开：视频库是播放页的主要入口之一，第一次打开应该看得见
  libraryCollapsed: false,
}

/**
 * settings 表里存的是字符串，'0' / 'false' 都得当成关。
 * 直接 Boolean('false') 是 **true**——和 vad-config 里同一条规则、同一种写法。
 */
function toBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw
  if (raw === null || raw === undefined || raw === '') return fallback
  const s = String(raw).trim().toLowerCase()
  if (s === '1' || s === 'true') return true
  if (s === '0' || s === 'false') return false
  return fallback
}

/** 任何来路不明的输入（数据库、IPC、旧版本残留）进来之前都要过这一道 */
export function sanitizeUiConfig(raw: Partial<Record<keyof UiConfig, unknown>>): UiConfig {
  return {
    libraryCollapsed: toBool(raw.libraryCollapsed, DEFAULT_UI_CONFIG.libraryCollapsed),
  }
}
