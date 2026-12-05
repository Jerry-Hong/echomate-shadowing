import { create } from 'zustand'
import { DEFAULT_UI_CONFIG, sanitizeUiConfig } from '@shared/ui-config'
import type { VideoSummary } from '@shared/types'
import { useRecordingStore } from './recording'

/**
 * 视频库（v2-M2 §4A）。只读本地库，**一次网络都不打**。
 *
 * 为什么单独一个 store 而不是挂在 captions store 上：captions 讲的是
 * "当前这个视频的字幕是什么"，整份东西在换视频时会被清空（见它的 EMPTY）。
 * 视频库恰恰相反——它要在换视频、甚至没有视频的时候都还在。
 */

export type VideosStatus = 'idle' | 'loading' | 'ready'

interface VideosState {
  status: VideosStatus
  items: VideoSummary[]
  /**
   * 勾选了哪些。用**数组**不用 Set：zustand 靠引用比较决定要不要重渲染，
   * 对一个原地 `add()` 的 Set 完全无感——界面上表现为"勾了但复选框没变"。
   */
  selected: string[]
  /** 确认框开着吗。app 内对话框，不用原生 confirm（阻塞主进程、E2E 也难测） */
  confirming: boolean

  /**
   * 用户**手动**把视频库收起来了（v2-M5 §7.3）。存库，下次打开还是收着的。
   *
   * ⚠️ 窗口窄到 1100–1280 时的**自动**收起不走这里，也不落库——
   * 那是从窗口宽度推出来的，见 shared/ui-config.ts 和 VideoLibrary。
   * 这两件事混成一个值的话，把窗口拖窄一次就等于替用户改掉了偏好。
   */
  libraryCollapsed: boolean
  /** 启动时把存好的收起状态读回来 */
  loadUi(): Promise<void>
  /** 手动收起 / 展开。先落库再改 state，和 mask / record 的 setter 一致 */
  setLibraryCollapsed(collapsed: boolean): Promise<void>

  /** 刷新列表。时机：app 启动、加载完一个视频、删除之后（§4A.3） */
  load(): Promise<void>
  toggle(videoId: string): void
  askRemove(): Promise<void>
  cancelRemove(): void
  /**
   * 真的删。返回**被删掉的那些 id**——调用方要据此判断
   * "删掉的是不是正在播的那个"，而这件事 store 自己不该知道
   * （它不认识播放器）。
   */
  remove(): Promise<string[]>
}

export const useVideosStore = create<VideosState>((set, get) => ({
  status: 'idle',
  items: [],
  selected: [],
  confirming: false,
  libraryCollapsed: DEFAULT_UI_CONFIG.libraryCollapsed,

  async loadUi() {
    const saved = await window.api.getShadowConfig()
    set({ libraryCollapsed: sanitizeUiConfig(saved.ui).libraryCollapsed })
  },

  /**
   * 先落库再改 state，和 setMask / setRecord 一致：反过来的话界面收起来了、
   * 库里没存上，下次启动又展开着，而用户明明记得自己收起过。
   */
  async setLibraryCollapsed(collapsed) {
    const saved = await window.api.setShadowConfig({ ui: { libraryCollapsed: collapsed } })
    set({ libraryCollapsed: sanitizeUiConfig(saved.ui).libraryCollapsed })
  },

  async load() {
    set({ status: 'loading' })
    const items = await window.api.listVideos()
    set((s) => ({
      status: 'ready',
      items,
      // 库里已经没有的 id 不许留在勾选里：留着的话"删除所选"会报一个
      // 对不上的数字，而用户看到的列表上根本没有那一项
      selected: s.selected.filter((id) => items.some((v) => v.videoId === id)),
    }))
  },

  toggle(videoId) {
    set((s) => ({
      selected: s.selected.includes(videoId)
        ? s.selected.filter((id) => id !== videoId)
        : [...s.selected, videoId],
    }))
  },

  async askRemove() {
    // 没选任何东西就不弹——弹一个"要删 0 个吗"只会让人以为点错了
    if (get().selected.length === 0) return

    /**
     * 开框之前**先把列表读一遍**，为的是 `vocabCount`。
     *
     * §4A.3 列的刷新时机是「启动 / 加载完一个视频 / 删除之后」，
     * 中间用户完全可能收藏好几个生词——那时列表里的 vocabCount 是旧的，
     * 确认框会少报条数。而这个数字存在的唯一理由就是让用户知道
     * "这次牵涉到我多少条生词"，报错了比不报更糟。
     * 本地 SQLite 读一次，没有网络开销。
     */
    await get().load()
    if (get().selected.length > 0) set({ confirming: true })
  },

  cancelRemove() {
    // 只关对话框，**勾选保留**：取消的意思是"再想想"，不是"重新勾一遍"
    set({ confirming: false })
  },

  async remove() {
    const ids = get().selected
    if (ids.length === 0) {
      set({ confirming: false })
      return []
    }

    await window.api.removeVideos(ids)
    // 先关框再刷新列表，顺序无所谓；但勾选必须清掉——
    // 那些 id 已经不存在了，留着下一次「删除所选」就会去删一堆空气
    set({ confirming: false, selected: [] })
    await get().load()
    /**
     * 录音占用跟着重读一次（v2-M4 §6.7，第 7 步）。
     *
     * 删视频会连带删掉它的录音（主进程那一侧），而**占用是全局的**：
     * 不重读的话，设置页还显示着删掉的那些字节，而"满了没有"也还按旧数算——
     * 原来已满的话，删完明明已经低于上限，录音却仍然是暂停的，
     * 界面上还挂着"录音已暂停：空间已满"。重读之后那条提示条自己就消失了
     * （store/recording.ts 的 applyUsage），麦克风也会自己回来
     * （player.ts 的 syncVad）。
     *
     * 放在**这里**而不是 VideoLibrary 组件里：删视频只有这一条路，
     * 搁在组件里的话，哪天多一个入口就会漏掉——而漏掉不报错。
     */
    await useRecordingStore.getState().loadUsage()
    return ids
  },
}))

/** 勾选的这些视频一共牵连多少条生词（确认框要用它报数） */
export function selectedVocabCount(items: VideoSummary[], selected: string[]): number {
  return items
    .filter((v) => selected.includes(v.videoId))
    .reduce((sum, v) => sum + v.vocabCount, 0)
}
