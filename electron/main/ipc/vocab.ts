import { ipcMain } from 'electron'
import type { VocabCleanupResponse, VocabCountView } from '@shared/types'
import { isCleanupMode } from '@shared/vocab-cleanup'
import type { Db } from '../services/db'
import { cleanupVocab, vocabCountView } from '../services/vocab'

/**
 * 生词本 1,000 条清理的 IPC（v2.1-M5-3，TDD §8.2）。业务逻辑都在 services/vocab.ts，这里只接线。
 *
 * 不和 vocab:save / list / remove 放在一起（ipc/lookup.ts）：那边注册时要建 dictService、
 * 读 `process.resourcesPath`，单测里起不来；这两条只碰库，单独一个文件才能在单测里
 * 直接验通道契约（tests/unit/vocab-ipc.test.ts）。
 *
 * ⚠️ 单测验的是"注册进去的处理函数对不对"，**验不到 index.ts 有没有调用这里、preload 有没有暴露**——
 * 那一段归 tests/e2e/vocab-cleanup.spec.ts（M4 "分开都对、接线断了全绿"的教训）。
 */
export function registerVocabIpc(getDb: () => Db | null): void {
  const dbError = { code: 'UNKNOWN' as const, message: '数据库尚未初始化' }

  ipcMain.handle('vocab:count', (): VocabCountView => {
    const db = getDb()
    if (!db) return { total: 0, shouldPrompt: false, wouldRemove: { keepRecent: 0, mastered: 0, all: 0 } }
    return vocabCountView(db)
  })

  /*
    ⚠️ mode 是渲染进程给的任意值，**先校验再碰库**：不认识的一律 ok: false、一行不删。
    清除不可恢复，宁可报错也不能把一个拼错的 mode 落到某个删除分支上。
  */
  ipcMain.handle('vocab:cleanup', (_e, mode: unknown): VocabCleanupResponse => {
    if (!isCleanupMode(mode)) {
      return { ok: false, error: { code: 'UNKNOWN', message: `不认识的清理方式：${String(mode)}` } }
    }
    const db = getDb()
    if (!db) return { ok: false, error: dbError }
    try {
      return { ok: true, ...cleanupVocab(db, mode) }
    } catch (e) {
      // 事务已经整体回滚，一行都没删
      const message = e instanceof Error ? e.message : '清理生词本失败。'
      return { ok: false, error: { code: 'UNKNOWN', message } }
    }
  })
}
