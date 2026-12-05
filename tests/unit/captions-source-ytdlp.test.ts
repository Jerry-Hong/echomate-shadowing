import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { YtDlpCaptionsSource } from '../../electron/main/services/captions-source'
import { fetchCaptionsCached } from '../../electron/main/services/captions-service'
import { openDb, type Db } from '../../electron/main/services/db'
import type { CaptionsResult } from '@shared/types'
import type { CaptionsSource } from '../../electron/main/services/captions-source'
import type { YtDlpProvisioner } from '../../electron/main/services/ytdlp-provision'

/**
 * 「抓字幕之前先确保有 yt-dlp」这件事（v2.1-M1 §4.3）。
 *
 * ⚠️ **这一层是唯一验得到它的地方**（§2.4）。打包层的 captions source
 * 永远是 fixture（网络闸拦着真身），所以 `captions:fetch` 走进
 * `YtDlpCaptionsSource.fetch()` 那一段在打包层根本不会发生。
 * 这里靠**构造时传 `{}` 当 env** 绕过闸 —— 那正是闸自己的文档说的
 * "真身 vs 替身的决策点"之外的一条缝。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-prov-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function fakeProvisioner(ensure: () => Promise<string>): {
  prov: YtDlpProvisioner
  ensureSpy: ReturnType<typeof vi.fn>
} {
  const ensureSpy = vi.fn(ensure)
  return {
    prov: {
      ensure: ensureSpy as unknown as YtDlpProvisioner['ensure'],
      status: () => ({ state: 'missing', path: null }),
      cancel: () => {},
    },
    ensureSpy,
  }
}

describe('YtDlpCaptionsSource 会先准备好 yt-dlp', () => {
  /**
   * 最要紧的一条：**provisioner 失败时，yt-dlp 一次都不该被 spawn。**
   *
   * 顺序错了（先 spawn 再准备）的表现是：第一次贴链接报一条
   * "找不到 yt-dlp"的技术错，而下载根本没发起过。
   */
  it('provisioner 抛的时候，错误原样传出来，不去 spawn 任何东西', async () => {
    const boom = new Error('下载失败了')
    const { prov, ensureSpy } = fakeProvisioner(async () => {
      throw boom
    })
    const src = new YtDlpCaptionsSource({}, prov)
    await expect(src.fetch(URL)).rejects.toBe(boom)
    expect(ensureSpy).toHaveBeenCalledTimes(1)
  })

  /**
   * 正面的一条：**真正被执行的就是 provisioner 给回来的那个路径。**
   *
   * 这里给一个真的小脚本（会 touch 一个标记文件再失败），
   * 所以"路径被用上了"是靠**文件系统上的痕迹**证明的，不是靠 mock 的调用记录——
   * 后者在"把路径取来又丢掉、照旧去查老的候选"这种改动下照样会绿。
   */
  it('跑的是 provisioner 给回来的那个路径', async () => {
    const marker = join(dir, 'ran')
    const bin = join(dir, 'fake-yt-dlp')
    writeFileSync(bin, `#!/bin/sh\ntouch ${marker}\nexit 1\n`)
    chmodSync(bin, 0o755)

    const { prov } = fakeProvisioner(async () => bin)
    const src = new YtDlpCaptionsSource({}, prov)

    // 这个替身必然失败（exit 1），我们只在乎它**被跑过**
    await expect(src.fetch(URL)).rejects.toBeTruthy()
    const { existsSync } = await import('node:fs')
    expect(existsSync(marker)).toBe(true)
  })

  it('链接本身不合法时连 provisioner 都不叫 —— 不为一个打错的链接去下 37MB', async () => {
    const { prov, ensureSpy } = fakeProvisioner(async () => '/x')
    const src = new YtDlpCaptionsSource({}, prov)
    await expect(src.fetch('https://example.com/not-a-video')).rejects.toMatchObject({
      code: 'BAD_URL',
    })
    expect(ensureSpy).not.toHaveBeenCalled()
  })
})

/**
 * ⚠️ **这是 §4.6 成立的全部前提**：已缓存的视频离线照常回播。
 *
 * 光断言"缓存视频能打开"证明不了任何事 —— 替身 source 本来就不碰 yt-dlp。
 * 要断言的是 **provisioner 一次都没被调用**。
 * 哪天有人把 provisioner 挪到 IPC 层（`captions:fetch` 的入口），这一条会立刻变红。
 */
describe('缓存命中不碰 provisioner（§4.6 的前提）', () => {
  let db: Db

  beforeEach(() => {
    db = openDb(join(dir, 'test.db'))
  })
  afterEach(() => db.close())

  it('第二次打开同一个视频，provisioner 一次都没被调用', async () => {
    const result: CaptionsResult = {
      video: { videoId: 'UF8uR6Z6KLc', url: URL, title: '缓存过的', durationMs: 1000 },
      cues: [{ text: 'thank you.', startMs: 1000, endMs: 2000 }],
      source: 'manual',
      hasWordTimings: false,
    }

    const { prov, ensureSpy } = fakeProvisioner(async () => '/never')
    /*
      替身 source 的第一行和真身的第一行一样：先 `ensure()`。
      真身自己的那个顺序由上面那组用例钉着（"provisioner 抛的时候不去 spawn"
      + "跑的是 provisioner 给回来的那个路径"），这里要验的是**另一件事**：
      `fetchCaptionsCached` 在命中缓存时根本不进 `source.fetch`，
      于是里面那个 `ensure()` 也不会发生。
    */
    const source: CaptionsSource = {
      fetch: async () => {
        await prov.ensure()
        return result
      },
    }

    // 第一次：没有缓存，走抓取 → provisioner 被叫一次
    const first = await fetchCaptionsCached(db, source, URL, { now: 1 })
    expect(first).toMatchObject({ ok: true, cached: false })
    expect(ensureSpy).toHaveBeenCalledTimes(1)

    // 第二次：命中缓存 → **一次都不该再叫**
    const second = await fetchCaptionsCached(db, source, URL, { now: 2 })
    expect(second).toMatchObject({ ok: true, cached: true })
    expect(ensureSpy).toHaveBeenCalledTimes(1)
  })
})
