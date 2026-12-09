import { create } from 'zustand'

/**
 * 跨组件的界面开关（v2.1-M2-4）。
 *
 * 目前只有一件事：**现在是不是在设置页**。
 *
 * 它本来是 `App.tsx` 的一个 `useState`，搬出来的原因只有一个：
 * 查词卡片在"没配好 AI"时要给一个「打开设置」按钮，而卡片在
 * `App → PlayPage → LookupCard` 三层之下。为这一个布尔值从顶上串三层回调，
 * 比一个 15 行的 store 更难读，而且下一个要用它的组件还得再串一遍。
 *
 * v2.2 起设置是**独立页面**（不再是叠在播放页上方的面板），所以没有"再点一下收起"
 * 这回事了：进去靠 `openSettings`，出来靠页面上的「返回跟读」或顶栏导航。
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
