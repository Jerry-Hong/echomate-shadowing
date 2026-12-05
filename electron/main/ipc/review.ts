import { ipcMain } from 'electron'
import type { ReviewConfig, ReviewGrade, ReviewGradeResponse } from '@shared/types'
import type { Db } from '../services/db'
import { overview, gradeEntry, type ReviewOverview } from '../services/review-service'
import { readReviewConfig, writeReviewConfig } from '../services/settings'

/**
 * 生词本与复习的 IPC（TDD §6、§7.5）。业务逻辑都在 review-service 里，这里只接线。
 *
 * ⚠️ 全部是**新增**通道。已有的 vocab:save / vocab:list / vocab:remove
 * 一个字都没动——设置页和那一整组查词 E2E 都压在它们上面。
 */
export function registerReviewIpc(getDb: () => Db | null): void {
  const dbError = { code: 'UNKNOWN' as const, message: '数据库尚未初始化' }

  const empty: ReviewOverview = {
    items: [],
    due: [],
    summary: { due: 0, total: 0, fresh: 0 },
    config: { pace: 'auto', dailyLimit: 30 },
  }

  /** 两个页面（生词本 / 复习）要的东西一次给全，省得来回凑 */
  ipcMain.handle('review:overview', (): ReviewOverview => {
    const db = getDb()
    return db ? overview(db, Date.now()) : empty
  })

  ipcMain.handle(
    'review:grade',
    (_e, vocabId: number, grade: ReviewGrade): ReviewGradeResponse => {
      const db = getDb()
      if (!db) return { ok: false, error: dbError }
      return gradeEntry(db, vocabId, grade, Date.now())
    },
  )

  ipcMain.handle('review:getConfig', (): ReviewConfig => {
    const db = getDb()
    return db ? readReviewConfig(db) : empty.config
  })

  ipcMain.handle('review:setConfig', (_e, config: ReviewConfig): ReviewConfig => {
    const db = getDb()
    if (!db) return empty.config
    writeReviewConfig(db, config)
    // 回读而不是回显入参：脏值在读的那一层就被归一化了，界面要看到归一化后的结果
    return readReviewConfig(db)
  })
}
