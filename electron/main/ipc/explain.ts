import { ipcMain, type BrowserWindow } from 'electron'
import type { LemmaResolver } from '@shared/explain-key'
import type { AiExplainInput, AiExplainStartResponse } from '@shared/types'
import type { VocabSearchDict } from '@shared/vocab-search'
import { clearExplains, countExplains } from '../services/ai-explain-store'
import type { Db } from '../services/db'
import { createExplainRunner, type ExplainRunner } from '../services/explain-runner'
import { readAboutMe } from '../services/settings'
import { recentVocabTerms } from '../services/vocab'
import type { LlmAccess } from '../services/llm/access'

/**
 * 流式 AI 解词的 IPC（v2.1-M3-3，TDD §6.3）。
 *
 * 一组四条：`lookup:ai:start`（invoke）、`lookup:ai:cancel`（invoke）、
 * `lookup:ai:push`（**主→渲染**推送，判别联合）。
 *
 * 这是本期**第三组**主→渲染推送（前两组：`study:*` 生命周期、`ytdlp:progress`），
 * 守卫也照抄那两组：窗口可能已经关了，`isDestroyed` 不查 `send` 会抛。
 *
 * 业务逻辑一行都不在这儿：调度在 `explain-runner`，缓存和折叠在 `explain-service`。
 * 这个文件只做三件事——接通道、把 sink 指到窗口上、把生命周期事件接到 `abortAll`。
 */
export function registerExplainIpc(opts: {
  getDb: () => Db | null
  llm: LlmAccess
  /**
   * 折叠要问的词典。和查词那条路**共用同一个实例**（见 index.ts 的注释）。
   *
   * ⚠️ 真身是 `DictService`，它同时满足 `VocabSearchDict`（查中文释义）——
   * 同步生词本时要用它重算 `search_text`（v2.1-M3-5），所以这里的类型
   * 把两个接口都要上。各传一个实例的话就有两条词典路径，而其中一条
   * 只有打包版才走得到（§2.4）。
   */
  dict: LemmaResolver & VocabSearchDict
  getWindow: () => BrowserWindow | null
}): ExplainRunner {
  const runner = createExplainRunner(
    () => {
      const db = opts.getDb()
      if (!db) return null
      return {
        db,
        // 传工厂：命中缓存那条路上一次都不碰 provider，
        // 没配 key 的人也要能看自己花钱生成过的讲解
        createProvider: opts.llm.providerFactory(db),
        // 每次解词现读（见 ExplainDeps.aboutMe）。读的是设置页存的那一份，不经过渲染进程
        aboutMe: () => readAboutMe(db),
        // 每次解词现读（见 ExplainDeps.recentVocab）。同样不经过渲染进程
        recentVocab: (exclude) => recentVocabTerms(db, exclude),
        dict: opts.dict,
        // 同一个实例，两种用法：折叠问原型、同步生词本问中文释义（见上面的 ⚠️）
        searchDict: opts.dict,
      }
    },
    (push) => {
      const win = opts.getWindow()
      // 窗口可能已经关了（用户在生成途中退出）。⚠️ 这一步只是"不往没了的窗口发消息"，
      // **真正要紧的是 abortAll**——那才是让模型停下来、不再计费的那一下
      if (win && !win.isDestroyed()) win.webContents.send('lookup:ai:push', push)
    },
  )

  ipcMain.handle(
    'lookup:ai:start',
    (_e, requestId: string, input: AiExplainInput): AiExplainStartResponse =>
      runner.start(requestId, input),
  )

  /** 取消。不认识的 id 一律 no-op：卡片关掉时顺手取消一次是正常操作，不该报错 */
  ipcMain.handle('lookup:ai:cancel', (_e, requestId: string): void => runner.cancel(requestId))

  /**
   * 缓存里有几条（设置页「AI 解词记录」那一组要显示「共 N 条」）。
   *
   * 显示条数不只是好看：它是「清除」那颗按钮的**阳性对照**——
   * 清之前是 0 的话，"清完变成 0"什么都证明不了（v2 §11a 的教训）。
   */
  ipcMain.handle('explain:count', (): number => {
    const db = opts.getDb()
    return db ? countExplains(db) : 0
  })

  /**
   * 清空讲解缓存（v2.1-M3-5）。返回清掉几条。
   *
   * ⚠️⚠️ **它只删 `ai_explains`，不碰生词本。** 已经收藏的词，讲解是**拷**进
   * `vocab_items.card_json` 的（`SavedExplain`），不是外键引用——
   * 顺手一起删的表现是用户的生词本突然集体变成空白卡片，而那些内容
   * 花过钱、不可重现。设置页那一组的文案必须把这件事说清楚。
   */
  ipcMain.handle('explain:clear', (): { cleared: number } => {
    const db = opts.getDb()
    return { cleared: db ? clearExplains(db) : 0 }
  })

  return runner
}
