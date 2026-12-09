import { create } from 'zustand'

/**
 * 跨组件的界面开关（v2.1-M2-4）。
 *
 * 目前只有一件事：**设置浮层开没开**。
 *
 * 它本来是 `App.tsx` 的一个 `useState`，搬出来的原因只有一个：
 * 查词卡片在"没配好 AI"时要给一个「打开设置」按钮，而卡片在
 * `App → PlayPage → LookupCard` 三层之下。为这一个布尔值从顶上串三层回调，
 * 比一个 15 行的 store 更难读，而且下一个要用它的组件还得再串一遍。
 *
 * 设置是盖在当前页面上的**浮层**（Settings.dc.html）：打开不换页，关掉还在原来那一页。
 * 关闭的三个入口（关闭按钮 / Esc / 点遮罩）都在 SettingsDialog 里，走的都是 `closeSettings`。
 *
 * 跟读页和复习页挂在 window 上的快捷键（空格、数字键）在浮层开着时要让路，
 * 它们各自读这里的 `settingsOpen`——浮层里的按钮按空格不该让底下的视频开始播。
 *
 * ⚠️ **只放纯界面状态**。任何需要落库、需要主进程参与的东西都不属于这儿
 * ——那些有自己的 store（lookup / player / vocab …）。
 */
interface UiState {
  settingsOpen: boolean
  openSettings(): void
  closeSettings(): void
}

export const useUiStore = create<UiState>((set) => ({
  settingsOpen: false,
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),
}))
