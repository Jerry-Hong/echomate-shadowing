import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  MIC_SETTINGS_URL,
  onboardingPending,
  registerOnboardingIpc,
} from '../../electron/main/ipc/onboarding'
import { readOnboardingDone, writeOnboardingDone } from '../../electron/main/services/settings'

/**
 * 首次启动引导在主进程这一侧的两件事：「走完了没有」记在哪儿、怎么读；
 * 以及「打开系统设置」在离线测试里**不许真的打开**。
 *
 * 和 vocab-ipc.test.ts 一样把 electron 换成替身：这里验的是通道契约，
 * 接线（index.ts 有没有注册、preload 有没有暴露）归 tests/e2e/onboarding.spec.ts。
 */

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, Handler>())
const opened = vi.hoisted(() => [] as string[])

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      if (handlers.has(channel)) throw new Error(`重复注册 ${channel}`)
      handlers.set(channel, fn)
    },
  },
  shell: {
    openExternal: async (url: string) => {
      opened.push(url)
    },
  },
}))

let dir: string
let db: Db | null

const doneRow = () =>
  db!.prepare("SELECT value FROM settings WHERE key = 'onboarding.doneAt'").get() as
    | { value: string }
    | undefined

beforeEach(() => {
  handlers.clear()
  opened.length = 0
  dir = mkdtempSync(join(tmpdir(), 'shadow-onboarding-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('引导走完了没有', () => {
  it('新库：没走过，要出引导', () => {
    expect(readOnboardingDone(db!)).toBe(false)
    expect(onboardingPending(db, {})).toBe(true)
  })

  it('记下之后不再出；库里是一行时间戳', () => {
    writeOnboardingDone(db!, 1_700_000_000_000)
    expect(readOnboardingDone(db!)).toBe(true)
    expect(onboardingPending(db, {})).toBe(false)
    expect(doneRow()).toEqual({ value: '1700000000000' })
  })

  it('重复记不改第一次的时刻', () => {
    writeOnboardingDone(db!, 1000)
    writeOnboardingDone(db!, 2000)
    expect(doneRow()).toEqual({ value: '1000' })
  })

  it('SHADOW_ONBOARDED=1（测试默认）：不出引导，而且**不往库里写**', () => {
    expect(onboardingPending(db, { SHADOW_ONBOARDED: '1' })).toBe(false)
    expect(doneRow()).toBeUndefined()
  })

  it("SHADOW_ONBOARDED 只认 '1'：'0' 和空串都照库里的来", () => {
    expect(onboardingPending(db, { SHADOW_ONBOARDED: '0' })).toBe(true)
    expect(onboardingPending(db, { SHADOW_ONBOARDED: '' })).toBe(true)
  })

  it('库没起来：不出引导', () => {
    expect(onboardingPending(null, {})).toBe(false)
  })
})

describe('onboarding IPC 契约', () => {
  it('恰好注册两条通道', () => {
    registerOnboardingIpc(() => db, {})
    expect([...handlers.keys()].sort()).toEqual([
      'onboarding:complete',
      'onboarding:openMicSettings',
    ])
  })

  it('onboarding:complete 写下那一行；库没起来时不抛', () => {
    registerOnboardingIpc(() => db, {})
    handlers.get('onboarding:complete')!({})
    expect(readOnboardingDone(db!)).toBe(true)

    handlers.clear()
    registerOnboardingIpc(() => null, {})
    expect(() => handlers.get('onboarding:complete')!({})).not.toThrow()
  })

  it('网络闸开着（离线测试）：不打开系统设置，如实回 opened: false', async () => {
    registerOnboardingIpc(() => db, { SHADOW_NO_NETWORK: '1' })
    const res = await handlers.get('onboarding:openMicSettings')!({})
    expect(res).toEqual({ opened: false, url: MIC_SETTINGS_URL })
    expect(opened).toEqual([])
  })

  it('正常运行：打开的是「隐私与安全性 › 麦克风」那一页', async () => {
    registerOnboardingIpc(() => db, {})
    const res = await handlers.get('onboarding:openMicSettings')!({})
    expect(res).toEqual({ opened: true, url: MIC_SETTINGS_URL })
    expect(opened).toEqual([MIC_SETTINGS_URL])
    expect(MIC_SETTINGS_URL).toContain('Privacy_Microphone')
  })
})
