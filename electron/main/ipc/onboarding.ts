import { ipcMain } from 'electron'
import type { Db } from '../services/db'
import { readOnboardingDone, writeOnboardingDone } from '../services/settings'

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
 * 首次启动引导在主进程这一侧只有一条通道：记下"走完了"。
 * 麦克风被拒时的「打开系统设置」和跟读控制里的是同一个按钮，通道在 ipc/extras.ts。
 */
export function registerOnboardingIpc(getDb: () => Db | null): void {
  ipcMain.handle('onboarding:complete', (): void => {
    const db = getDb()
    if (db) writeOnboardingDone(db, Date.now())
  })
}
