import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ReviewSummary,
  VocabCleanupMode,
  VocabCleanupResponse,
  VocabCountView,
  VocabItem,
} from '@shared/types'
import { useVocabStore } from '../../src/store/vocab'

/**
 * 生词本 store 的清理两件事（v2.1-M5-4，TDD §8.2）。
 *
 * 要钉住的是"**清完之后刷新**"写在 store 里：复习角标、生词本列表、今日队列都从 `load()` 来，
 * 漏掉的表现是角标停在 1,000、不报错。e2e 也盯着这件事（不切页面看角标），
 * 这里多一层是因为它在 store 层就能看清"调没调 reviewOverview"。
 *
 * ⚠️ 这一层**验不到** `LookupCard` 有没有挂上提示组件——那一段只有 e2e 看得见。
 */

const countVocab = vi.fn<() => Promise<VocabCountView>>()
const cleanupVocab = vi.fn<(mode: VocabCleanupMode) => Promise<VocabCleanupResponse>>()
const reviewOverview = vi.fn()

function item(id: number): VocabItem {
  return { entry: { id, term: `w${id}` } } as unknown as VocabItem
}

function overview(ids: number[]) {
  const summary: ReviewSummary = { due: ids.length, total: ids.length, fresh: 0 }
  return {
    items: ids.map(item),
    due: ids.map(item),
    summary,
    config: { pace: 'auto', dailyLimit: 30 },
  }
}

beforeEach(() => {
  countVocab.mockReset()
  cleanupVocab.mockReset()
  reviewOverview.mockReset()
  ;(globalThis as unknown as { window: unknown }).window = {
    api: { countVocab, cleanupVocab, reviewOverview },
  }
  useVocabStore.setState({
    status: 'ready',
    items: [1, 2, 3].map(item),
    due: [1, 2, 3].map(item),
    summary: { due: 1000, total: 1000, fresh: 0 },
    openId: null,
  })
})

describe('cleanup', () => {
  it.each(['keep-recent', 'mastered', 'all'] as const)(
    '%s 成功之后重新 load()：复习计数跟着变',
    async (mode) => {
      cleanupVocab.mockResolvedValue({ ok: true, removed: 700, total: 300 })
      reviewOverview.mockResolvedValue(overview([3]))

      const res = await useVocabStore.getState().cleanup(mode)

      expect(res).toEqual({ ok: true, removed: 700, total: 300 })
      expect(cleanupVocab).toHaveBeenCalledWith(mode)
      expect(reviewOverview).toHaveBeenCalledTimes(1)
      // 先删、再读：顺序反了读到的是删之前的数
      expect(cleanupVocab.mock.invocationCallOrder[0]).toBeLessThan(
        reviewOverview.mock.invocationCallOrder[0],
      )
      expect(useVocabStore.getState().summary).toEqual({ due: 1, total: 1, fresh: 0 })
    },
  )

  it('later 一行不删，不用刷新', async () => {
    cleanupVocab.mockResolvedValue({ ok: true, removed: 0, total: 1000 })
    const res = await useVocabStore.getState().cleanup('later')
    expect(res).toEqual({ ok: true, removed: 0, total: 1000 })
    expect(cleanupVocab).toHaveBeenCalledWith('later')
    expect(reviewOverview).not.toHaveBeenCalled()
  })

  it('失败：错误原样带回去，不刷新（事务已整体回滚，没东西变）', async () => {
    const error = { code: 'UNKNOWN' as const, message: 'database is locked' }
    cleanupVocab.mockResolvedValue({ ok: false, error })
    const res = await useVocabStore.getState().cleanup('all')
    expect(res).toEqual({ ok: false, error })
    expect(reviewOverview).not.toHaveBeenCalled()
    expect(useVocabStore.getState().summary.total).toBe(1000)
  })

  it('当前展开的那条被删了：openId 清空；还在就留着', async () => {
    cleanupVocab.mockResolvedValue({ ok: true, removed: 2, total: 1 })
    reviewOverview.mockResolvedValue(overview([3]))

    useVocabStore.setState({ openId: 1 })
    await useVocabStore.getState().cleanup('keep-recent')
    expect(useVocabStore.getState().openId).toBeNull()

    useVocabStore.setState({ openId: 3 })
    await useVocabStore.getState().cleanup('keep-recent')
    expect(useVocabStore.getState().openId).toBe(3)
  })
})

describe('countForCleanup', () => {
  it('原样转交 vocab:count，不动 state', async () => {
    const view: VocabCountView = {
      total: 1000,
      shouldPrompt: true,
      wouldRemove: { keepRecent: 700, mastered: 0, all: 1000 },
    }
    countVocab.mockResolvedValue(view)
    const before = useVocabStore.getState()
    expect(await useVocabStore.getState().countForCleanup()).toEqual(view)
    expect(useVocabStore.getState()).toBe(before)
  })
})
