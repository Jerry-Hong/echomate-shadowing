import { create } from 'zustand'
import { DEFAULT_MASK_CONFIG, sanitizeMaskConfig } from '@shared/mask-config'
import type { MaskMode } from '@shared/types'

/**
 * 字幕遮盖（v2-M2 §4B）。模式和比例存库，**种子只活在内存里**。
 *
 * 单独一个 store，不挂在 captions 上：captions 讲的是"当前这个视频的字幕
 * 是什么"，换视频时整份清空；遮盖设置要跨视频活着。
 */

/**
 * 换一个新种子，并且**保证和上一个不同**。
 *
 * 2³² 分之一的概率而已，但撞上那一次用户看到的是"我选了 50%，
 * 挖的洞一个没变"——他只会以为这个按钮坏了。一行代码的保险。
 */
function nextSeed(prev: number): number {
  let seed = prev
  while (seed === prev) seed = Math.floor(Math.random() * 0x1_0000_0000)
  return seed
}

/** 上一次用的是哪种遮盖。只为快捷键 M 记着，不落库——落库的是当前模式本身 */
let lastMasked: Exclude<MaskMode, 'none'> = 'all'

interface MaskState {
  mode: MaskMode
  ratio: number
  /**
   * 这一次"选择"的随机种子。遮不遮某个词 = 纯函数(种子, 句号, 词序号, 比例)，
   * 所以只要它不变，重播、重渲染、切 tab、往回拖进度条看到的洞都在原地。
   *
   * **只有两个地方会改它**（§4B.2）：用户选了模式或比例、重新打开一个视频。
   * 不是"我们记得别去动它"，是没有第三个入口。
   */
  seed: number

  /** 启动时把存好的模式与比例读回来 */
  load(): Promise<void>
  setMode(mode: MaskMode): Promise<void>
  setRatio(ratio: number): Promise<void>
  /**
   * 快捷键 M：遮盖一键开 / 关（v2.2，评估报告 C2）。
   *
   * 关 = 切到「不遮盖」；开 = 回到**上一次用的那种遮盖**（没用过就是「始终遮盖」）。
   * 走的还是 `setMode`，所以照样落库、照样换种子。
   */
  toggle(): Promise<void>
  /** 重新洗牌。重新打开视频时由 captions store 调一次 */
  reshuffle(seed?: number): void

  /**
   * 哪几句已经揭开了（§4B.3）。**只在内存里**，和种子一样不落库——
   * §4B.3：关掉视频或重新打开，全部重新遮上，方便下次再练。
   */
  revealed: ReadonlySet<number>
  /**
   * 报告"第 index 句听完了"。**调用方不需要知道当前是什么模式**——
   * 播放器那边只负责陈述事实，记不记在这里决定。
   */
  revealUnit(index: number): void
  /** 清空揭开记录。重新打开视频 / 回到"等待链接"时由 captions store 调 */
  clearRevealed(): void
}

export const useMaskStore = create<MaskState>((set, get) => ({
  mode: DEFAULT_MASK_CONFIG.mode,
  ratio: DEFAULT_MASK_CONFIG.ratio,
  seed: 1,
  revealed: new Set<number>(),

  async load() {
    const saved = await window.api.getShadowConfig()
    const clean = sanitizeMaskConfig(saved.mask)
    set({ mode: clean.mode, ratio: clean.ratio })
  },

  /**
   * 两个 setter 都**无条件重新洗牌**，包括"选回当前这个值"——
   * §4B.2 说的是"每次**选择**都重新随机"，不是"每次值变了才随机"。
   * 两次都点 50%，同一个词可能这次被遮、下次不被遮，这是要的效果。
   *
   * 先落库再改 state，和 setAutoShadow 一致：反过来的话界面变了、
   * 库里没存上，下次启动又回到旧值，而用户明明看见它变过。
   */
  async setMode(mode) {
    if (mode !== 'none') lastMasked = mode
    const saved = await window.api.setShadowConfig({ mask: { mode } })
    const clean = sanitizeMaskConfig(saved.mask)
    set({ mode: clean.mode, ratio: clean.ratio, seed: nextSeed(get().seed) })
  },

  async setRatio(ratio) {
    const saved = await window.api.setShadowConfig({ mask: { ratio } })
    const clean = sanitizeMaskConfig(saved.mask)
    set({ mode: clean.mode, ratio: clean.ratio, seed: nextSeed(get().seed) })
  },

  async toggle() {
    const mode = get().mode
    if (mode !== 'none') {
      lastMasked = mode
      await get().setMode('none')
    } else {
      await get().setMode(lastMasked)
    }
  },

  reshuffle(seed) {
    // ⚠️ **不碰 revealed**：§4B.3 要求切比例 / 重新随机时揭开记录保留
    //（已经揭开的句子不受比例影响）
    set({ seed: seed ?? nextSeed(get().seed) })
  },

  revealUnit(index) {
    /**
     * **只在「边听边揭」模式下累积**（2026-10-11 定）。
     *
     * 不加这个判断的话：用户先在「不遮盖」下看完整个视频，再切到「边听边揭」
     * 想练一遍——整篇已经全开了，这个模式当场失效，只能重载视频。
     * 「始终遮盖」同理（§4B.3：它本来就不自动揭开）。
     *
     * 放在这里而不是放在播放器那边，是为了让 player.ts 完全不认识遮盖模式：
     * 它只说"第 N 句听完了"，是不是要记下来是遮盖这一层自己的事。
     */
    if (get().mode !== 'reveal') return
    if (index < 0) return

    const prev = get().revealed
    if (prev.has(index)) return
    // 必须换一个新 Set：zustand 靠引用比较决定要不要重渲染，
    // 原地 add 的话界面上那一句永远不会揭开（和 selected 同一个坑）
    set({ revealed: new Set(prev).add(index) })
  },

  clearRevealed() {
    if (get().revealed.size === 0) return
    set({ revealed: new Set<number>() })
  },
}))
