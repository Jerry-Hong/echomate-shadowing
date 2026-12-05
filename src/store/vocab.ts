import { create } from 'zustand'
import { matchesQuery } from '@shared/review'
import type {
  ReviewConfig,
  ReviewGrade,
  ReviewSummary,
  VocabCleanupMode,
  VocabCleanupResponse,
  VocabCountView,
  VocabItem,
} from '@shared/types'

export type VocabStatus = 'idle' | 'loading' | 'ready'

/**
 * 点了「跳回原句」之后留给播放页的一张便条。
 *
 * 为什么要经过一个中间状态而不是直接跳：字幕是异步抓的，点的那一刻
 * 目标视频多半还没加载。所以这里只记下"要去哪儿"，播放页等字幕就绪后再消费。
 */
export interface JumpTarget {
  videoId: string
  /** 拿它去全文里找那一句（见 findUnitByText） */
  needle: string
}

interface VocabState {
  status: VocabStatus
  items: VocabItem[]
  due: VocabItem[]
  summary: ReviewSummary
  config: ReviewConfig
  /** 生词本的搜索词 */
  query: string
  /** 生词本里当前展开的那条 */
  openId: number | null
  jump: JumpTarget | null

  load(): Promise<void>
  setQuery(q: string): void
  open(id: number | null): void
  remove(id: number): Promise<void>
  grade(vocabId: number, g: ReviewGrade): Promise<void>
  setConfig(config: ReviewConfig): Promise<void>
  requestJump(target: JumpTarget): void
  clearJump(): void
  /**
   * 1,000 条清理提示要的数（v2.1-M5-4，§8.2）：条数、要不要提示、三种清理各删几条。
   * 只读，不动 state——提示是查词弹窗里的一块局部界面，状态归它自己。
   */
  countForCleanup(): Promise<VocabCountView>
  /**
   * 执行一种清理。**不可恢复、不做备份**。
   *
   * ⚠️ 三种删除成功之后**在这里**重新 `load()`：复习角标（App 顶栏的 summary.due）、
   * 生词本列表、今日队列都跟着变。刷新写在 store 里而不是调用方，
   * 是为了以后别的地方也调清理时不会漏掉这一步——漏掉的表现是角标停在 1,000，不报错。
   * `later` 一行不删，不用刷新。
   */
  cleanup(mode: VocabCleanupMode): Promise<VocabCleanupResponse>
}

const EMPTY_SUMMARY: ReviewSummary = { due: 0, total: 0, fresh: 0 }

export const useVocabStore = create<VocabState>((set, get) => ({
  status: 'idle',
  items: [],
  due: [],
  summary: EMPTY_SUMMARY,
  config: { pace: 'auto', dailyLimit: 30 },
  query: '',
  openId: null,
  jump: null,

  async load() {
    set({ status: 'loading' })
    const v = await window.api.reviewOverview()
    set({
      status: 'ready',
      items: v.items,
      due: v.due,
      summary: v.summary,
      config: v.config,
    })
  },

  setQuery: (query) => set({ query }),
  open: (openId) => set({ openId }),

  async remove(id) {
    await window.api.removeVocab(id)
    // 重新拉一次而不是本地删一条：汇总数字、今日队列都跟着变了，
    // 本地改的话总有一处会忘记同步。
    if (get().openId === id) set({ openId: null })
    await get().load()
  },

  async grade(vocabId, g) {
    const res = await window.api.gradeReview(vocabId, g)
    if (!res.ok) {
      await get().load()
      return
    }

    // 评过的这条立刻从队列里拿掉——等 load() 回来再消失的话，
    // 中间那几十毫秒里它还在屏幕上，手快的人会评第二次。
    set((s) => ({
      due: s.due.filter((i) => i.entry.id !== vocabId),
      summary: { ...s.summary, due: Math.max(0, s.summary.due - 1) },
      items: s.items.map((i) =>
        i.entry.id === vocabId ? { ...i, state: res.ok ? res.state : i.state } : i,
      ),
    }))
  },

  async setConfig(config) {
    const saved = await window.api.setReviewConfig(config)
    set({ config: saved })
    // 每日上限变了，今日队列的长度跟着变
    await get().load()
  },

  requestJump: (jump) => set({ jump }),
  clearJump: () => set({ jump: null }),

  countForCleanup: () => window.api.countVocab(),

  async cleanup(mode) {
    const res = await window.api.cleanupVocab(mode)
    if (!res.ok || mode === 'later') return res
    await get().load()
    // 当前展开的那条可能刚被删掉：留着 openId 的话，生词本页会去展开一条不存在的
    const openId = get().openId
    if (openId !== null && !get().items.some((i) => i.entry.id === openId)) set({ openId: null })
    return res
  },
}))

/** 按搜索词过滤。放在 store 外面是因为它是纯的——组件里直接用，不必进 state */
export function filterVocab(items: VocabItem[], query: string): VocabItem[] {
  return items.filter((i) => matchesQuery(i.entry, query))
}
