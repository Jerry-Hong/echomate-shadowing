import { ipcMain, shell } from 'electron'
import { ALL_TIPS_SEEN, isTipId, type TipsSeen } from '@shared/tips'
import type { Db } from '../services/db'
import { networkBlocked } from '../services/no-network'
import { readTipsSeen, writeTipSeen } from '../services/settings'

/** macOS「系统设置 › 隐私与安全性 › 麦克风」那一页 */
export const MIC_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'

/**
 * 两件零碎的事，都只给界面上的提示用：
 *
 *   · `tips:get` / `tips:seen` —— 用到时才出现的提示看过没有（shared/tips.ts）；
 *   · `system:openMicSettings` —— 没有麦克风权限时的「打开系统设置」
 *     （跟读控制里的说明和首次启动引导的麦克风那一屏共用这一条）。
 *
 * 环境变量是两个测试缝：
 *   · `SHADOW_TIPS=0` —— 当作两条提示都看过。四百多条端到端用例每条都是一个全新的库，
 *     不关的话每条用例的字幕上方都会多出一条提示，把量位置的那些用例全推歪。
 *     专门测提示的用例不设它。
 *   · 测试用的独立数据目录（`SHADOW_USER_DATA`）存在、或者网络闸开着（离线测试）时
 *     **不真的打开系统设置**——那会在跑测试的这台机器上弹出一个系统窗口。只把要打开的地址回给界面。
 */
export function registerExtrasIpc(getDb: () => Db | null, env: NodeJS.ProcessEnv = process.env): void {
  const tipsOff = env.SHADOW_TIPS === '0'
  const dryRun = env.SHADOW_USER_DATA !== undefined || networkBlocked(env)

  ipcMain.handle('tips:get', (): TipsSeen => {
    const db = getDb()
    // 库没起来时当作都看过：提示记不下来的话，每次启动都会再弹一遍
    if (tipsOff || !db) return ALL_TIPS_SEEN
    return readTipsSeen(db)
  })

  ipcMain.handle('tips:seen', (_e, id: unknown): TipsSeen => {
    const db = getDb()
    if (tipsOff || !db) return ALL_TIPS_SEEN
    if (isTipId(id)) writeTipSeen(db, id)
    return readTipsSeen(db)
  })

  /** 返回要打开的地址和有没有真的打开（测试靠它确认按钮接上了） */
  ipcMain.handle('system:openMicSettings', async (): Promise<{ url: string; opened: boolean }> => {
    if (dryRun) return { url: MIC_SETTINGS_URL, opened: false }
    try {
      await shell.openExternal(MIC_SETTINGS_URL)
      return { url: MIC_SETTINGS_URL, opened: true }
    } catch (e) {
      console.warn('[mic] 打不开系统设置：', e)
      return { url: MIC_SETTINGS_URL, opened: false }
    }
  })
}
