import { ipcMain, shell } from 'electron'
import type { Db } from '../services/db'
import { networkBlocked } from '../services/no-network'
import { readOnboardingDone, writeOnboardingDone } from '../services/settings'

/** 「系统设置 › 隐私与安全性 › 麦克风」。macOS 认这个地址，直接落在那一页 */
export const MIC_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'

type Env = Record<string, string | undefined>

/**
 * 这次启动要不要出首次启动引导。
 *
 * `SHADOW_ONBOARDED=1` 是测试用的缝：端到端用例默认都设它，四百多条用例
 * 不必每条先点掉引导。引导自己的用例不设它，走的就是库里那一行。
 * 库没起来时不出引导——那时候应用本身就不正常，不该再盖一层介绍上去。
 */
export function onboardingPending(db: Db | null, env: Env = process.env): boolean {
  if (env.SHADOW_ONBOARDED === '1') return false
  return db !== null && !readOnboardingDone(db)
}

/**
 * 首次启动引导的两条通道。都只碰本机：一条写库，一条打开系统设置。
 */
export function registerOnboardingIpc(getDb: () => Db | null, env: Env = process.env): void {
  ipcMain.handle('onboarding:complete', (): void => {
    const db = getDb()
    if (db) writeOnboardingDone(db, Date.now())
  })

  ipcMain.handle(
    'onboarding:openMicSettings',
    async (): Promise<{ opened: boolean; url: string }> => {
      // 离线测试里不许真的打开：用例跑的时候这台电脑可能有人在用
      if (networkBlocked(env)) return { opened: false, url: MIC_SETTINGS_URL }
      try {
        await shell.openExternal(MIC_SETTINGS_URL)
        return { opened: true, url: MIC_SETTINGS_URL }
      } catch (e) {
        console.warn('[onboarding] 打不开系统设置：', e)
        return { opened: false, url: MIC_SETTINGS_URL }
      }
    },
  )
}
