import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import {
  SCREENSHOT_DIR,
  expect,
  expectNoFocusRing,
  expectReadFromCache,
  expectVisibleFocusRing,
  readDb,
  test,
} from './fixtures'
import type { RecordingEntry, RecordingSaveResponse, RecordingUsage } from '@shared/types'

/**
 * `recording:*` 五条通道的 IPC 契约（v2-M4 §6.4）。
 *
 * 为什么这一组是 E2E 而不是单测：要验的恰恰是**单测验不到的那几层**——
 * preload 到底有没有把这五个方法暴露出去、`ipcMain.handle` 到底有没有注册、
 * 以及**跨进程序列化之后 Uint8Array 还是不是 Uint8Array**。
 * 最后那一条尤其要紧：结构化克隆把它退化成普通对象是**静默**的，
 * 落到磁盘上就是一个点开没声音的垃圾文件。
 * services/recordings.ts 的文件与 SQL 语义由 tests/unit/recordings.test.ts 覆盖。
 *
 * 这一组**不需要麦克风**：字节是渲染进程自己造的。
 * "音频从哪儿来"（真实模型真的交回了音频）由 tests/dev 那一层验——
 * 那里有真实的 Silero 和一段注入的真实语音。
 *
 * 一次网络都不打。
 */

const VIDEO = 'UF8uR6Z6KLc'

/**
 * 通过真实的 preload 存一句录音。字节由测试给（内容可认），
 * 其余字段给一组有意义的默认值。
 *
 * `patch` 里几个字段故意是 `unknown`：坏入参那条用例要送非法类型进去，
 * 而**那正是这条通道要挡住的东西**——类型只约束我们自己的调用点，
 * 挡不住跨进程边界（见 services/recordings.ts 的注释）。
 */
interface SavePatch {
  videoId?: unknown
  unitIndex?: unknown
  /** 普通数组进页面，页面里再包成 Uint8Array（结构化克隆不传类型化数组的意图） */
  bytes?: number[]
  text?: string
  startMs?: number
  endMs?: number
}

async function save(window: Page, patch: SavePatch = {}): Promise<RecordingSaveResponse> {
  return window.evaluate(async (p: SavePatch) => {
    const input = {
      videoId: 'UF8uR6Z6KLc',
      unitIndex: 0,
      durationMs: 1700,
      startMs: 1000,
      endMs: 3000,
      text: 'hello there',
      segSig: 'v6:500',
      ...p,
      bytes: new Uint8Array(p.bytes ?? [82, 73, 70, 70, 1, 2, 3, 4]),
    }
    return globalThis.window.api.saveRecording(
      input as unknown as Parameters<typeof globalThis.window.api.saveRecording>[0],
    )
  }, patch)
}

const list = (window: Page, videoId = VIDEO): Promise<RecordingEntry[]> =>
  window.evaluate((v) => globalThis.window.api.listRecordings(v), videoId)

const usage = (window: Page): Promise<RecordingUsage> =>
  window.evaluate(() => globalThis.window.api.recordingUsage())

/** 取回字节。IPC 那头给的是 Uint8Array，这里转成普通数组好比对 */
const read = (window: Page, unitIndex = 0, videoId = VIDEO): Promise<number[] | null> =>
  window.evaluate(
    async ([v, i]) => {
      const bytes = await globalThis.window.api.getRecording(v as string, i as number)
      return bytes ? Array.from(bytes) : null
    },
    [videoId, unitIndex] as [string, number],
  )

const recordingsDir = (userDataDir: string) => join(userDataDir, 'recordings')

// ── 回听那几组共用的夹具（§6.1 / §6.3）。放模块级：第 5 步那组也要用 ──

/**
 * 一段能被浏览器解码的真 WAV（16kHz 单声道 440Hz）。空壳字节解不出来。
 *
 * 默认 3 秒而不是零点几秒：太短的话录音在断言跑到之前就播完了、
 * 回听已经退出（src 被收掉、readyState 归 0），用例会以"没播"的样子变红——
 * 而实际上它播完了。时长是这一层的夹具参数，不是产品行为。
 */
function toneWav(ms = 3000): number[] {
  const rate = 16_000
  const n = Math.round((rate * ms) / 1000)
  const bytes: number[] = []
  const push32 = (v: number) => bytes.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255)
  const push16 = (v: number) => bytes.push(v & 255, (v >> 8) & 255)
  const ascii = (t: string) => [...t].forEach((c) => bytes.push(c.charCodeAt(0)))

  ascii('RIFF'); push32(36 + n * 2); ascii('WAVE')
  ascii('fmt '); push32(16); push16(1); push16(1); push32(rate); push32(rate * 2); push16(2); push16(16)
  ascii('data'); push32(n * 2)
  for (let i = 0; i < n; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000)
    push16(v < 0 ? v + 0x10000 : v)
  }
  return bytes
}

/**
 * 盯住 `<audio>` 的**整个播放过程**，而不是在某一刻取一次样。
 *
 * 取样是会骗人的：录音播完之后回听会退出、`src` 被收掉、`readyState` 归 0，
 * 于是"真的播过"和"从来没播"在事后看起来一模一样。这里在点击**之前**
 * 挂上监听，记下过程中见过的最大值 —— 那才是"用户真的听到了"的证据。
 */
async function watchAudio(window: Page) {
  await window.evaluate(() => {
    const el = document.querySelector('[data-testid="record-audio"]') as HTMLAudioElement
    const log = {
      playing: false,
      maxReadyState: 0,
      maxCurrentTime: 0,
      duration: -1,
      src: '',
      error: null as string | null,
      ended: false,
    }
    ;(window as unknown as { __audioLog: typeof log }).__audioLog = log

    const snap = () => {
      log.maxReadyState = Math.max(log.maxReadyState, el.readyState)
      log.maxCurrentTime = Math.max(log.maxCurrentTime, el.currentTime)
      if (Number.isFinite(el.duration)) log.duration = el.duration
      if (el.currentSrc || el.getAttribute('src')) log.src = el.currentSrc || el.getAttribute('src') || ''
    }
    el.addEventListener('loadedmetadata', snap)
    el.addEventListener('playing', () => {
      log.playing = true
      snap()
    })
    el.addEventListener('timeupdate', snap)
    el.addEventListener('ended', () => {
      log.ended = true
      snap()
    })
    el.addEventListener('error', () => {
      log.error = `code ${el.error?.code ?? '?'}`
    })
  })
}

const audioLog = (window: Page) =>
  window.evaluate(
    () =>
      (
        window as unknown as {
          __audioLog: {
            playing: boolean
            maxReadyState: number
            maxCurrentTime: number
            duration: number
            src: string
            error: string | null
            ended: boolean
          }
        }
      ).__audioLog,
  )

/** `<audio>` 此刻的状态。只用于"停下来了没有"这类事后断言 */
const audioState = (window: Page) =>
  window.evaluate(() => {
    const el = document.querySelector('[data-testid="record-audio"]') as HTMLAudioElement | null
    if (!el) return null
    return {
      src: el.currentSrc || el.getAttribute('src') || '',
      readyState: el.readyState,
      paused: el.paused,
      currentTime: el.currentTime,
      duration: Number.isFinite(el.duration) ? el.duration : -1,
    }
  })


test('preload 暴露了五个方法，空库的返回值是空值而不是 null / 抛错', async ({ window }) => {
  const types = await window.evaluate(() => ({
    save: typeof globalThis.window.api.saveRecording,
    get: typeof globalThis.window.api.getRecording,
    list: typeof globalThis.window.api.listRecordings,
    clear: typeof globalThis.window.api.clearRecordings,
    usage: typeof globalThis.window.api.recordingUsage,
  }))
  expect(types).toEqual({
    save: 'function',
    get: 'function',
    list: 'function',
    clear: 'function',
    usage: 'function',
  })

  expect(await list(window)).toEqual([])
  expect(await read(window)).toBeNull()
  // 默认上限 500MB 一起带回来，界面不用再问一次配置
  expect(await usage(window)).toEqual({ bytes: 0, count: 0, maxBytes: 500 * 1024 * 1024 })
})

/**
 * ⚠️ 这条是本组的重点：**字节逐字节往返**。
 *
 * 跨进程把 Uint8Array 退化成 `{0:82,1:73,…}` 是静默的，
 * 而后果是磁盘上一个存得下、列得出、点开没声音的文件。
 */
test('存一句再取回来，字节逐字节相同', async ({ window, userDataDir }) => {
  const bytes = [82, 73, 70, 70, 9, 8, 7, 6, 5, 0, 255]
  const res = await save(window, { unitIndex: 3, bytes })

  expect(res.ok).toBe(true)
  if (res.ok) expect(res.usage).toEqual({ bytes: bytes.length, count: 1, maxBytes: 500 * 1024 * 1024 })

  expect(await read(window, 3)).toEqual(bytes)
  // 文件真的在那儿，而且名字就是约定的那个（§6.4）
  expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['3.wav'])
})

test('recording:list 的返回形状：句号 + 时长 + 字节 + 录的时候那一句什么样', async ({
  window,
}) => {
  await save(window, { unitIndex: 2, text: 'this is the sentence' })

  const [entry] = await list(window)
  // 一个一个字段地钉类型：跨进程序列化丢字段是静默的，
  // 界面上只表现为"那一句的回听按钮莫名其妙不出现"
  expect(entry.unitIndex).toBe(2)
  expect(entry.durationMs).toBe(1700)
  expect(entry.bytes).toBe(8)
  expect(entry.startMs).toBe(1000)
  expect(entry.endMs).toBe(3000)
  expect(entry.text).toBe('this is the sentence')
  expect(entry.segSig).toBe('v6:500')
  expect(typeof entry.createdAt).toBe('number')
  expect(entry.createdAt).toBeGreaterThan(0)

  // 多出来的字段也要拦住：索引背着音频字节走意味着类型漂了（§6.4：list 不带字节）
  expect(Object.keys(entry).sort()).toEqual(
    ['bytes', 'createdAt', 'durationMs', 'endMs', 'segSig', 'startMs', 'text', 'unitIndex'].sort(),
  )
})

test('每句只保留最新一次：同一句再存一次是覆盖，占用不叠加', async ({ window, userDataDir }) => {
  await save(window, { unitIndex: 1, bytes: [1, 2, 3] })
  await save(window, { unitIndex: 1, bytes: [9, 9, 9, 9, 9, 9, 9] })

  expect(await list(window)).toHaveLength(1)
  expect((await usage(window)).bytes).toBe(7)
  expect(await read(window, 1)).toEqual([9, 9, 9, 9, 9, 9, 9])
  expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['1.wav'])

  // 落库的索引也只有一行（主键是 videoId + 句号）
  const rows = readDb(userDataDir, (db) =>
    db.prepare('SELECT video_id, unit_index, bytes FROM recordings').all(),
  )
  expect(rows).toEqual([{ video_id: VIDEO, unit_index: 1, bytes: 7 }])
})

/**
 * 坏入参不许把主进程打挂：`ipcMain.handle` 里抛出来的异常会在渲染侧
 * 变成一个没人接的 rejected promise，界面上只表现为"录音有时候就是不工作"。
 */
test('坏入参一律得到 ok:false，而且磁盘上什么都没多', async ({ window, userDataDir }) => {
  const cases: Array<[string, Parameters<typeof save>[1]]> = [
    ['路径穿越', { videoId: '../../escaped' }],
    ['videoId 不是字符串', { videoId: 42 }],
    ['句号是负数', { unitIndex: -1 }],
    ['句号不是数字', { unitIndex: 'first' }],
    ['没有字节', { bytes: [] }],
  ]

  for (const [name, patch] of cases) {
    const res = await save(window, patch)
    expect(res.ok, `${name} 应该被拒`).toBe(false)
    if (!res.ok) expect(res.reason).toBe('bad-input')
  }

  expect(existsSync(recordingsDir(userDataDir))).toBe(false)
  expect((await usage(window)).count).toBe(0)
})

test('删除全部：表清空、目录没了、占用归零，返回删掉的条数', async ({ window, userDataDir }) => {
  await save(window, { unitIndex: 0 })
  await save(window, { unitIndex: 1 })
  await save(window, { videoId: 'NQSjGEYAbJE', unitIndex: 0 })
  expect((await usage(window)).count).toBe(3)

  const res = await window.evaluate(() => globalThis.window.api.clearRecordings())
  expect(res.removed).toBe(3)
  expect(res.usage.bytes).toBe(0)
  expect(res.usage.count).toBe(0)

  expect(await list(window)).toEqual([])
  expect(existsSync(recordingsDir(userDataDir))).toBe(false)
  expect(readDb(userDataDir, (db) => db.prepare('SELECT COUNT(*) n FROM recordings').get())).toEqual(
    { n: 0 },
  )
})

/**
 * 把录音打开，并停在设置页上（原来这一步是点设置页的「开启跟读录音」）。
 *
 * v2.2 设置页去掉了那个开关——录音改成跟读时手动开始和结束。store 里的标志这时还在
 * 起作用，所以直接改配置，再进设置页让 store 把它读回来（那一行挂载时会读一次）。
 */
async function enableRecording(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => globalThis.window.api.setShadowConfig({ record: { enabled: true } }))
  await page.getByTestId('settings-open').click()
  await expect(page.getByTestId('record-settings')).toHaveAttribute('data-enabled', 'true')
}

/**
 * 设置页那一组（§6.1 / §6.5 / §6.7）。
 *
 * **默认关**是隐私承诺的一部分，所以正面钉住；隐私文案也钉——
 * 它和 electron-builder.yml 里那句是一对，改一处漏一处的话，
 * 应用里说"只在本机保存"而系统弹窗还写着"不会保存"。
 */
test.describe('设置页 · 录音最多占用', () => {
  const open = async (window: Page) => {
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings')).toBeVisible()
  }

  test('上限默认 500MB，占用显示 0；没有录音开关', async ({ window }) => {
    await open(window)

    const group = window.getByTestId('record-settings')
    await expect(group).toHaveAttribute('data-enabled', 'false')
    await expect(group).toHaveAttribute('data-max-bytes', String(500 * 1024 * 1024))
    // v2.2：录音改成跟读时手动开始和结束，设置页不再有「开启跟读录音」
    await expect(window.getByTestId('record-enabled')).toHaveCount(0)
    await expect(group).toContainText('已用 0 MB')
    await expect(window.getByTestId('record-usage')).toHaveText('0 MB')
    await expect(window.getByTestId(`record-max-${500 * 1024 * 1024}`)).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  /** §6.5：开启录音就违背了"不会保存"，所以这一段必须说清存在哪、会不会上传 */
  test('隐私文案说清楚了：只保存在本机、不上传，旁边就能一键清理', async ({ window }) => {
    await open(window)

    const privacy = window.getByTestId('record-privacy')
    await expect(privacy).toContainText('只保存在本机')
    await expect(privacy).toContainText('不会上传')
    // "怎么删"由同一行里的按钮回答
    await expect(window.getByTestId('record-settings').getByTestId('record-clear')).toHaveText('清理全部录音')
  })

  test('档位存得住：关掉再打开设置页还是刚选的那一档', async ({ window }) => {
    await open(window)

    await window.getByTestId(`record-max-${100 * 1024 * 1024}`).click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute(
      'data-max-bytes',
      String(100 * 1024 * 1024),
    )

    await window.getByTestId('settings-close').click()
    await open(window)

    await expect(window.getByTestId(`record-max-${100 * 1024 * 1024}`)).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  /** 改一下上限不该顺手把 VAD 的四个键也写进库（§9 的补丁式写入） */
  test('只改上限时，库里只多两行 shadow.record.*', async ({ window, userDataDir }) => {
    await open(window)
    await window.getByTestId('record-max-0').click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-max-bytes', '0')

    const keys = readDb(userDataDir, (db) =>
      (
        db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%' ORDER BY key").all() as Array<{
          key: string
        }>
      ).map((r) => r.key),
    )
    expect(keys).toEqual(['shadow.record.enabled', 'shadow.record.maxBytes'])
  })

  test('占用和删除按钮始终显示；删除前先确认，确认后归零', async ({ window, userDataDir }) => {
    await save(window, { unitIndex: 0, bytes: new Array(2048).fill(7) })
    await save(window, { unitIndex: 1, bytes: new Array(1024).fill(7) })

    await open(window)
    // 读回来的占用是真实字节数（3KB → 显示 3 KB）
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-used-bytes', '3072')
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-count', '2')

    // 不可恢复的操作：先确认
    await window.getByTestId('record-clear').click()
    // 句数在确认框里说（那一行的说明只写占了多大）
    await expect(window.getByTestId('record-confirm-text')).toContainText('全部 2 句录音')
    await expect(window.getByTestId('record-confirm-text')).toContainText('找不回来')

    // 先点取消：什么都不该少
    await window.getByTestId('record-confirm-cancel').click()
    await expect(window.getByTestId('record-confirm')).toHaveCount(0)
    expect((await usage(window)).count).toBe(2)

    await window.getByTestId('record-clear').click()
    await window.getByTestId('record-confirm-ok').click()

    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-used-bytes', '0')
    await expect(window.getByTestId('record-usage')).toContainText('0 MB')
    expect(existsSync(recordingsDir(userDataDir))).toBe(false)
    // 没东西可删时按钮变灰：点一个什么都不会发生的按钮、再弹一个
    // "要删除全部 0 句吗"，只会让人以为点错了
    await expect(window.getByTestId('record-clear')).toBeDisabled()
  })
})

/**
 * 回听 / 原声→我的 / 重录（v2-M4 §6.1 / §6.3，第 3 步）。
 *
 * 这一层**不需要麦克风**：录音直接通过 `recording:save` 预置进去，
 * 等价于"这一句已经录过了"。于是"按钮出不出现、播不播得响、
 * 四条退出路径干不干净"全都验得到，而不依赖这台机器有没有麦。
 * "音频真的来自模型"由 tests/dev 那一层验。
 *
 * ⚠️ 界面断言必须量到**用户真的听得到**：光看按钮状态会在
 * "src 没设上 / 字节坏了 / 自动播放被拦"这三种情况下全部假绿。
 */
test.describe('回听与重录', () => {
  const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

  /**
   * 加载视频、给第 index 句预置一条录音、开跟读并停在那一句。
   *
   * ⚠️ 预置完要**再加载一次**。"哪几句有录音"是在字幕就绪那一刻读回来的
   * （player 的 setUnits → recording.loadForVideo），所以绕过界面直接写进库
   * 之后，渲染层并不知道。第二次加载走的是"读本地库"那条路（不联网），
   * 和用户重新打开一个视频完全一样。
   *
   * 录音的 meta 用的是**那一句真实的** startMs / endMs / 文本：
   * 第 5 步的"断句变了就判失效"要拿它和当前单元比，预置一份假的会让那组用例
   * 验的是另一回事。
   */
  async function pausedWithRecording(window: Page, index = 0) {
    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    const el = window.getByTestId('sentence').nth(index)
    const startMs = Number(await el.getAttribute('data-start-ms'))
    const endMs = Number(await el.getAttribute('data-end-ms'))
    const text = (await el.textContent())?.trim() ?? ''
    await save(window, { unitIndex: index, bytes: toneWav(), text, startMs, endMs })

    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    // 「读自本地库」= 第二次加载真的走完了（第一次是现抓的，没有这个徽章）
    // v2-M5：它搬进了「更多…」浮层（§7.1 第 7 条），点开验完再收起来
    await expectReadFromCache(window)

    await window.getByTestId('shadow-toggle').click()
    // 点这一句 → 它成为当前跟读句，再拖到句末让跟读停下来
    await el.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1200) / step) * step)))
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
      timeout: 20_000,
    })
    return { startMs, endMs }
  }

  test('这一句有录音时才出现三个按钮；没录过的句子上一个都没有', async ({ window }) => {
    await pausedWithRecording(window, 0)

    await expect(window.getByTestId('record-listen')).toBeVisible()
    await expect(window.getByTestId('record-compare')).toBeVisible()
    await expect(window.getByTestId('record-redo')).toBeVisible()

    // 换到没录过的下一句：按钮全收起来
    await window.getByTestId('shadow-continue').click()
    await expect(window.getByTestId('record-listen')).toHaveCount(0)
    await expect(window.getByTestId('record-compare')).toHaveCount(0)
    await expect(window.getByTestId('record-redo')).toHaveCount(0)
  })

  /**
   * ⚠️ 本组最重要的一条：**用户真的听得到**。
   * `src` 是个 blob:、解码出了时长、而且 currentTime 真的在走。
   */
  test('「听我的」：audio 真的拿到了录音数据并且播起来了', async ({ window }) => {
    await pausedWithRecording(window, 0)
    await watchAudio(window)
    await window.getByTestId('record-listen').click()

    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-record',
      'reviewing',
    )
    await expect(window.getByTestId('record-review-state')).toContainText('我的录音')

    // 真的开始播了（playing 事件），而且走了一段时间
    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)
    await expect
      .poll(async () => (await audioLog(window)).maxCurrentTime, { timeout: 10_000 })
      .toBeGreaterThan(0.1)

    const log = await audioLog(window)
    expect(log.error, '解码/加载不该报错').toBeNull()
    expect(log.src.startsWith('blob:'), `src 应该是 blob:，实际 ${log.src}`).toBe(true)
    // 解出了时长 = 字节真的是一段能播的音频，不是一坨坏数据
    expect(log.duration).toBeGreaterThan(0.2)
    expect(log.maxReadyState).toBeGreaterThanOrEqual(2)
  })

  /**
   * 播完之后**停在当前句**（§6.3）。
   *
   * 这一层自动跟读是关着的（默认），所以验的是"视频没被往下带"：
   * 还停在第 0 句、还是暂停、三个按钮回来了。
   * 状态机那个 `standby` phase（它要防的是"听完随口一声就被自动续播走"）
   * 只在自动跟读开着时才有意义，归 tests/dev 那一层验。
   */
  test('播完停在当前句：视频不往下走，按钮回来可以再听一次', async ({ window }) => {
    await pausedWithRecording(window, 0)
    const bar = window.locator('[data-testid="shadow-bar"]')
    await window.getByTestId('record-listen').click()

    // 0.5 秒的录音，播完之后退出回听
    await expect(bar).not.toHaveAttribute('data-record', 'reviewing', { timeout: 10_000 })
    await expect(bar).toHaveAttribute('data-index', '0')
    await expect(bar).toHaveAttribute('data-paused', 'true')
    await expect(window.getByTestId('record-listen')).toBeVisible()
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
  })

  test('「原声→我的」：先回到句首播原声，到句末自动接上录音', async ({ window }) => {
    const { startMs } = await pausedWithRecording(window, 0)
    await watchAudio(window)
    await window.getByTestId('record-compare').click()

    // 原声这一半：播放器回到句首并且在播。
    // 位置要 poll——seek 是发出去了，但 data-current-ms 要等下一次 200ms 轮询才回写
    await expect(window.getByTestId('record-review-state')).toContainText('原声')
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
    await expect
      .poll(
        async () =>
          Math.abs(
            Number(await window.getByTestId('controls').getAttribute('data-current-ms')) - startMs,
          ),
        { timeout: 10_000 },
      )
      .toBeLessThan(1500)

    // 到句末 → 暂停视频、接上我的录音
    await expect(window.getByTestId('record-review-state')).toContainText('我的录音', {
      timeout: 20_000,
    })
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
    await expect
      .poll(async () => (await audioLog(window)).maxCurrentTime, { timeout: 10_000 })
      .toBeGreaterThan(0.1)
  })

  test('「重录」：这一句的录音被删掉，回到等你开口，而且录完不会自动续播', async ({
    window,
    userDataDir,
  }) => {
    await pausedWithRecording(window, 0)
    expect((await list(window)).map((e) => e.unitIndex)).toEqual([0])

    await window.getByTestId('record-redo').click()

    // 真的删了：索引、文件、占用三处一致
    await expect.poll(async () => (await list(window)).length).toBe(0)
    expect(existsSync(join(recordingsDir(userDataDir), VIDEO, '0.wav'))).toBe(false)
    expect((await usage(window)).count).toBe(0)

    // 按钮收起来（这一句现在没有录音了），仍然停在这一句
    await expect(window.getByTestId('record-listen')).toHaveCount(0)
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '0')
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-paused', 'true')
  })

  /**
   * **四条退出路径**（§6.3）。每条都要求：回听停下来、`<audio>` 真的不响了、
   * 状态不残留。靠的是状态机那条"离开 reviewing 就收尾"，不是各自记得清。
   */
  test.describe('退出回听', () => {
    test('按「继续」：录音停下，跟读走到下一句', async ({ window }) => {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-listen').click()
      await expect.poll(async () => (await audioState(window))?.paused).toBe(false)

      await window.getByTestId('shadow-continue').click()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '1')
      await expect(window.locator('[data-testid="shadow-bar"]')).not.toHaveAttribute(
        'data-record',
        'reviewing',
      )
    })

    test('拖进度条：录音停下，回听状态不残留', async ({ window }) => {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-listen').click()
      await expect.poll(async () => (await audioState(window))?.paused).toBe(false)

      const seek = window.getByTestId('seek')
      await seek.fill('60000')

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(window.locator('[data-testid="shadow-bar"]')).not.toHaveAttribute(
        'data-record',
        'reviewing',
      )
    })

    test('关掉跟读模式：录音停下', async ({ window }) => {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-listen').click()
      await expect.poll(async () => (await audioState(window))?.paused).toBe(false)

      await window.getByTestId('shadow-toggle').click()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(window.getByTestId('record-listen')).toHaveCount(0)
    })

    test('换视频：录音停下，新视频上没有残留的回听状态', async ({ window }) => {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-listen').click()
      await expect.poll(async () => (await audioState(window))?.paused).toBe(false)

      await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=NQSjGEYAbJE')
      await window.getByTestId('load-button').click()
      await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(window.getByTestId('record-listen')).toHaveCount(0)
    })

    test('点「停」：立刻停在当前句', async ({ window }) => {
      await pausedWithRecording(window, 0)
      await window.getByTestId('record-listen').click()
      await expect.poll(async () => (await audioState(window))?.paused).toBe(false)

      await window.getByTestId('record-stop').click()

      await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
      await expect(window.locator('[data-testid="shadow-bar"]')).not.toHaveAttribute(
        'data-record',
        'reviewing',
      )
      await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '0')
    })
  })
})

/**
 * 全文里逐句回听的麦克风图标 + 失效判定（v2-M4 §6.1 / §6.4，第 5 步）。
 *
 * 两条硬约束，都要**正面**验：
 *   · 图标只是播放入口——点它不改变当前跟读句、不跳转视频（§6.1）；
 *   · 失效的录音（断句变了）两处入口都不出现（§6.4）。
 */
test.describe('全文里的麦克风图标', () => {
  const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

  /** 读出第 index 句的真实 startMs / endMs / 文本 */
  async function unitInfo(window: Page, index: number) {
    const el = window.getByTestId('sentence').nth(index)
    return {
      startMs: Number(await el.getAttribute('data-start-ms')),
      endMs: Number(await el.getAttribute('data-end-ms')),
      text: (await el.textContent())?.trim() ?? '',
    }
  }

  const icon = (window: Page, index: number) =>
    window.locator(`[data-testid="record-icon"][data-index="${index}"]`)

  /**
   * 预置若干句录音，然后**重新加载一次**让索引被读回来
   * （和上一组同一个理由：绕过界面写库之后渲染层并不知道）。
   */
  async function seed(
    window: Page,
    specs: Array<{ index: number; text?: string; startMs?: number }>,
  ) {
    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    for (const spec of specs) {
      const real = await unitInfo(window, spec.index)
      await save(window, {
        unitIndex: spec.index,
        bytes: toneWav(),
        text: spec.text ?? real.text,
        startMs: spec.startMs ?? real.startMs,
        endMs: real.endMs,
      })
    }

    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    // v2-M5：「读自本地库」搬进了「更多…」浮层（§7.1 第 7 条），点开验完再收起来
    await expectReadFromCache(window)
  }

  test('只有录过的句子旁边有图标，没录过的没有', async ({ window }) => {
    await seed(window, [{ index: 1 }, { index: 3 }])

    await expect(window.getByTestId('record-icon')).toHaveCount(2)
    await expect(icon(window, 1)).toBeVisible()
    await expect(icon(window, 3)).toBeVisible()
    await expect(icon(window, 0)).toHaveCount(0)
    await expect(icon(window, 2)).toHaveCount(0)
  })

  /**
   * ⚠️ 回归点：图标**不能进这一句的文本**。
   *
   * 第一版把字符写成了文本子节点，于是 🎤 进了 `textContent`：
   * 框选整句复制会多一个表情、查词上下文的兜底分支会把它送给模型、
   * 落库的"录的时候这一句是什么样"也跟着变味（e2e:dev 当场变红）。
   * 现在字符由 CSS 的 ::before 画（和句首 `>>` 同一条规矩）。
   */
  test('图标不进句子的文本：选中整句复制不会多出一个表情', async ({ window }) => {
    await seed(window, [{ index: 1 }])
    await expect(icon(window, 1)).toBeVisible()

    const { text, inner } = await window.evaluate(() => {
      const el = document.querySelectorAll('[data-testid="sentence"]')[1]
      return { text: el.textContent ?? '', inner: el.querySelectorAll('button').length }
    })
    expect(inner, '图标按钮确实在这一句里面').toBe(1)
    expect(text).not.toContain('🎤')
    expect(text).not.toContain('🔊')
    // 和落库时记下的文本逐字一致（§6.4 的失效判定就靠它）
    const [entry] = await list(window)
    expect(text.trim()).toBe(entry.text)
  })

  /**
   * ⚠️ 本组重点一：**点图标真的播出了这一句的录音**。
   * 光断言图标存在会在"src 没设上 / 字节坏了 / 自动播放被拦"三种情况下假绿。
   */
  test('点图标真的把这一句的录音播出来了', async ({ window }) => {
    await seed(window, [{ index: 2 }])
    await watchAudio(window)

    await icon(window, 2).click()

    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)
    await expect
      .poll(async () => (await audioLog(window)).maxCurrentTime, { timeout: 10_000 })
      .toBeGreaterThan(0.1)

    const log = await audioLog(window)
    expect(log.error, '解码/加载不该报错').toBeNull()
    expect(log.src.startsWith('blob:'), `src 应该是 blob:，实际 ${log.src}`).toBe(true)
    expect(log.duration).toBeGreaterThan(0.2)
    // 图标自己也要显示"正在播这一句"
    await expect(icon(window, 2)).toHaveAttribute('data-playing', 'true')
  })

  /**
   * ⚠️ 本组重点二：**不改跟读状态、不跳转视频**（§6.1）。
   * 外层那一句的 onClick 是「从这句重播」，不拦住事件冒泡的话，
   * 点图标会顺手把视频跳走——而那是这条约束明说不该发生的事。
   */
  test('点图标不跳转视频、不改当前跟读句', async ({ window }) => {
    await seed(window, [{ index: 2 }])

    // 先把跟读停在第 0 句，并记下播放位置
    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('sentence').nth(0).click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '0')
    await window.getByTestId('play-toggle').click() // 暂停下来，位置就不动了
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
    const before = Number(await window.getByTestId('controls').getAttribute('data-current-ms'))

    await watchAudio(window)
    await icon(window, 2).click()
    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)

    // 当前跟读句还是第 0 句，视频没被播起来、位置也没跳
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
    const after = Number(await window.getByTestId('controls').getAttribute('data-current-ms'))
    expect(Math.abs(after - before)).toBeLessThan(500)
  })

  test('正在回听一句时点另一句的图标：先停掉上一条，再播新的', async ({ window }) => {
    await seed(window, [{ index: 1 }, { index: 3 }])
    await watchAudio(window)

    await icon(window, 1).click()
    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)
    await expect(icon(window, 1)).toHaveAttribute('data-playing', 'true')

    await icon(window, 3).click()
    // 播的是新的那一句（图标状态只会有一个为真）
    await expect(icon(window, 3)).toHaveAttribute('data-playing', 'true')
    await expect(icon(window, 1)).toHaveAttribute('data-playing', 'false')
    await expect
      .poll(async () => (await audioState(window))?.paused, { timeout: 10_000 })
      .toBe(false)
  })

  /**
   * 失效判定（§6.4）：录的时候那一句是什么样，和现在对不上就不认。
   *
   * 这里直接把一条录音的 `text` 存成别的内容，等价于"断句规则变了之后
   * 这个编号已经是另一句话"——而那是真机上会发生、但在测试里很难
   * 真的触发的情况（要改规则版本、重抓字幕）。
   */
  test('断句变了之后对不上的录音：图标不显示，当前句也不出现三个按钮', async ({ window }) => {
    await seed(window, [
      { index: 1 }, // 有效
      { index: 2, text: '这一句在录的时候完全是另一段话' }, // 文本对不上 → 失效
      { index: 3, startMs: 999_999 }, // 起点对不上 → 失效
    ])

    // 三条录音都在库里
    expect((await list(window)).map((e) => e.unitIndex)).toEqual([1, 2, 3])
    // 但只有有效的那一条有图标
    await expect(window.getByTestId('record-icon')).toHaveCount(1)
    await expect(icon(window, 1)).toBeVisible()

    // 跟读停到失效的那一句上：三个按钮一个都不出现
    await window.getByTestId('shadow-toggle').click()
    /**
     * ⚠️ 这里**不 seek**，直接点那一句让它播到末尾自己停下来。
     *
     * 进度条的 step 是 1000ms，`fill()` 会把目标吸附到整秒——短句上
     * 那一下会落到**上一句**里（实测：这一句起点 7100ms，吸附后是 7000ms），
     * 于是跟读停在上一句、这条用例验的就是别的东西了。
     * 这一句只有两秒，等它播完比算对齐简单也更稳。
     */
    await window.getByTestId('sentence').nth(2).click()
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
      timeout: 20_000,
    })
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '2')
    await expect(window.getByTestId('record-listen')).toHaveCount(0)
    await expect(window.getByTestId('record-compare')).toHaveCount(0)
    await expect(window.getByTestId('record-redo')).toHaveCount(0)
  })

  test('换视频之后，上一个视频的图标和正在播的录音都不残留', async ({ window }) => {
    await seed(window, [{ index: 1 }])
    await watchAudio(window)
    await icon(window, 1).click()
    await expect.poll(async () => (await audioLog(window)).playing, { timeout: 10_000 }).toBe(true)

    await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=NQSjGEYAbJE')
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    await expect(window.getByTestId('record-icon')).toHaveCount(0)
    await expect.poll(async () => (await audioState(window))?.paused).toBe(true)
  })
})

/**
 * 录音空间上限（v2-M4 §6.7，第 6 步）。
 *
 * ## 为什么这一组能跑得起来
 *
 * 靠 `recordMaxBytes` 这条**只有主进程读**的测试缝把四个档位缩到 KB 量级
 * （见 tests/e2e/fixtures.ts）。不缩的话，验"到顶"要真的写满 100MB，
 * 一条用例几十秒，于是这条路实际上就不会被自动验。
 * 档位的**换算关系**保持原样：100MB → 4KB、500MB → 20KB、1GB → 40KB、不限 → 不限，
 * 所以"在设置页点一下小档位就满了"这条（§6.7 最后一行）也验得到。
 *
 * ## 这一层验什么、不验什么
 *
 * · 验**契约**：到顶之后 `recording:save` 回 `ok:false / reason:'full'`，
 *   而且磁盘上一个字节都没多（§6.7 第 1 条）。
 * · 验**界面**：提示条、「取消」之后那个持续可见的徽标、「清理」的确认框、
 *   改小上限立刻生效（§6.7 第 4、5 条）。
 * · **不**验"真的录到了一半然后被拒"——那要真实麦克风和真实语音，归 tests/dev。
 *
 * 一次网络都不打。
 */
test.describe('录音空间上限', () => {
  // 100MB → 4KB、500MB → 20KB（默认档）、1GB → 40KB、不限 → 不限
  test.use({ recordMaxBytes: '4096,20480,40960,0' })

  const LIMIT_500MB = 20_480
  const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

  /** n 个字节的"录音"。内容不重要，这一组验的全是字节数 */
  const blob = (n: number) => new Array(n).fill(7)

  /** 加载视频 + 开录音 + 开跟读模式。界面那几条用例的起点 */
  async function armRecording(window: Page) {
    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    await enableRecording(window)
  }

  /**
   * ⚠️ 本组重点一：**到顶之后一个字节都不写**（§6.7 第 1 条）。
   *
   * "拒了但顺手留下一个文件"比不拒更糟：它永远占着空间，而索引里找不到它，
   * 用户点「删除全部」之后占用也降不到 0。
   */
  test('到顶之后下一句被拒（reason full），磁盘上一个字节都没多', async ({
    window,
    userDataDir,
  }) => {
    // 这一句越线（见下一条：越线那一句要让它录完）
    expect((await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })).ok).toBe(true)

    const res = await save(window, { unitIndex: 1, bytes: blob(1000) })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('full')
      // 说清楚"去清理"，不然用户只知道没录上、不知道该干什么
      expect(res.error.message).toContain('清理')
      // 占用一起带回来，界面不用再问一遍
      expect(res.usage.bytes).toBe(LIMIT_500MB + 500)
      expect(res.usage.maxBytes).toBe(LIMIT_500MB)
    }

    expect(readdirSync(join(recordingsDir(userDataDir), VIDEO))).toEqual(['0.wav'])
    expect((await usage(window)).count).toBe(1)
  })

  /**
   * ⚠️ 本组重点二：**越线那一句让它录完**（§6.7 第 2 条，2026-10-14 Xixi 定）。
   *
   * 一句跟读会分好几段到达（§6.2），每段都把整条重编一遍发来。
   * 判"下一段也拒"的话，盘上留下的是**半句**——而界面上它是一条有录音、
   * 点开能播的句子，听起来就是自己读了一半。
   */
  test('越线的那一句继续存，下一句才开始拒', async ({ window }) => {
    // 第一段还没到顶
    expect((await save(window, { unitIndex: 3, bytes: blob(6000) })).ok).toBe(true)
    // 第二段把整条重写，这一下越过了上限 —— 仍然要收下
    expect((await save(window, { unitIndex: 3, bytes: blob(25_000) })).ok).toBe(true)
    expect((await usage(window)).bytes).toBe(25_000)

    const next = await save(window, { unitIndex: 4, bytes: blob(100) })
    expect(next.ok).toBe(false)
    if (!next.ok) expect(next.reason).toBe('full')
  })

  /**
   * 「不限」**永不提示、永不停止**（§6.7 最后一条）。
   *
   * 这一条走的是**界面上那个档位按钮**，不是直接改环境变量：
   * "点了「不限」之后主进程真的不再判了"正是要验的那一步。
   */
  test('选了「不限」：存到多大都不拒，也不弹提示条', async ({ window }) => {
    await armRecording(window)
    await window.getByTestId('record-max-0').click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-max-bytes', '0')

    for (const i of [0, 1, 2]) {
      expect((await save(window, { unitIndex: i, bytes: blob(50_000) })).ok, `第 ${i} 句`).toBe(true)
    }
    expect((await usage(window)).bytes).toBe(150_000)
    expect((await usage(window)).maxBytes).toBe(0)

    // 占用远超任何限额档位，但「不限」下既不满也不提示
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'false')
    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)
  })

  /**
   * ⚠️ 本组重点三：**「取消」之后那个标记必须还在**（§6.7 第 5 条）。
   *
   * 提示条关掉之后，徽标是唯一的迹象。没有它的话界面上一切如常，
   * 而每一句都在被拒——用户以为自己在录，回头发现什么都没有。
   */
  test('到顶弹提示条；点「取消」提示条消失，但跟读栏的标记还在', async ({ window }) => {
    // 先把空间占满（开录音之前存：开录音那一下会把占用读回来）
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })
    await armRecording(window)

    // 提示条：说清已占用、上限、以及"要清理"
    const notice = window.getByTestId('record-limit-notice')
    await expect(notice).toBeVisible()
    await expect(window.getByTestId('record-limit-text')).toContainText('录音已占用')
    await expect(window.getByTestId('record-limit-text')).toContainText('上限')
    await expect(window.getByTestId('record-limit-text')).toContainText('清理')
    // 设置页那一组也说了一句（用户来设置页多半正是因为"怎么不录了"）
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    await expect(window.getByTestId('record-full-hint')).toBeVisible()

    await window.getByTestId('settings-close').click()
    await window.getByTestId('shadow-toggle').click()

    // 徽标写着"已暂停"，而且跟读栏上挂出了 data-record-full
    const badge = window.getByTestId('record-badge')
    await expect(badge).toContainText('空间已满')
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-record-full',
      'true',
    )

    await window.getByTestId('record-limit-cancel').click()

    await expect(notice).toHaveCount(0)
    // 关掉提示条**不改变任何事实**：标记还在，而且照旧拒
    await expect(badge).toContainText('空间已满')
    await expect(badge).toHaveAttribute('data-full', 'true')
    const res = await save(window, { unitIndex: 1, bytes: blob(100) })
    expect(res.ok).toBe(false)
  })

  /**
   * ⚠️ 本组重点四：**「清理」走确认框，确认后录音恢复**（§6.7 第 4 条）。
   *
   * 入口走的是**徽标**（§6.7 第 5 条："点它可以清理"）——提示条已经被关掉了，
   * 这时候徽标是唯一的入口，它必须真的点得动。
   */
  test('点徽标 → 确认框 → 确认后删掉全部录音，录音恢复', async ({ window, userDataDir }) => {
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })
    await armRecording(window)
    await window.getByTestId('settings-close').click()
    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('record-limit-cancel').click()

    // 先走一遍"取消确认"：什么都不该少
    await window.getByTestId('record-badge').click()
    await expect(window.getByTestId('record-cleanup')).toBeVisible()
    // 默认焦点在「取消」上、看得出来（M7-5c，BACKLOG #76）：鼠标点开的，F4 在这里红
    await expectVisibleFocusRing(window.getByTestId('record-cleanup-cancel'))
    await expectNoFocusRing(window.getByTestId('record-cleanup-ok'))
    await expect(window.getByTestId('record-cleanup-text')).toContainText('找不回来')
    await window.getByTestId('record-cleanup-cancel').click()
    await expect(window.getByTestId('record-cleanup')).toHaveCount(0)
    expect((await usage(window)).count).toBe(1)
    await expect(window.getByTestId('record-badge')).toContainText('空间已满')

    // 这一次确认
    await window.getByTestId('record-badge').click()
    await window.getByTestId('record-cleanup-ok').click()

    // 真的删了：索引、文件、占用三处一致
    await expect(window.getByTestId('record-cleanup')).toHaveCount(0)
    await expect.poll(async () => (await usage(window)).count).toBe(0)
    expect(existsSync(recordingsDir(userDataDir))).toBe(false)

    // 不满了：徽标回到普通态、提示条不在、而且**真的又存得进去**
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-record-full',
      'false',
    )
    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)
    expect((await save(window, { unitIndex: 1, bytes: blob(100) })).ok).toBe(true)
  })

  /**
   * ⚠️ 本组重点五：**改小上限立刻生效**（§6.7 最后一行）。
   *
   * 8KB 的占用在 500MB 那一档（缩成 20KB）还没满，在 100MB 那一档（4KB）就满了。
   * 点一下档位按钮，提示条当场出现、主进程当场开始拒——
   * 不用重开应用、也不用等下一句。
   */
  test('改小上限：当场弹提示条，下一句当场被拒', async ({ window }) => {
    await save(window, { unitIndex: 0, bytes: blob(8000) })
    await armRecording(window)

    // 500MB 这一档下还有空间
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'false')
    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)

    await window.getByTestId(`record-max-${100 * 1024 * 1024}`).click()

    await expect(window.getByTestId('record-limit-notice')).toBeVisible()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    const res = await save(window, { unitIndex: 1, bytes: blob(100) })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')

    // 反过来也成立：改回大档位，马上又能存（§6.7 没要求"清理才能恢复"——
    // 停止保存是"已用 ≥ 上限"算出来的，上限变大就自然不满了）
    await window.getByTestId(`record-max-${1024 * 1024 * 1024}`).click()
    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)
    expect((await save(window, { unitIndex: 1, bytes: blob(100) })).ok).toBe(true)
  })

  /**
   * ⚠️ 本组重点六：**删掉那个视频，占用立刻跟着降，录音自己恢复**
   * （§6.4 的保留策略 + §6.7，第 7 步）。
   *
   * 这是"清理"之外的第二条让空间降下来的路，而它**不经过录音那一侧的任何界面**——
   * 用户删的是视频。不重读占用的话，删完明明已经低于上限，提示条还挂着、
   * 录音还是暂停的（store/videos.ts 的 remove 里那一下 loadUsage 就是为此）。
   */
  test('从视频库删掉那个视频：占用立刻降下来，提示条消失，录音恢复', async ({
    window,
    userDataDir,
  }) => {
    // A 上塞满录音，B 上也放一条（删 A 不该把 B 的带走）
    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    // ⚠️ 先存 B 那条小的，再用 A 那条大的把空间顶满——反过来的话
    // B 这一句会被当成"越线之后的下一句"而拒掉（§6.7），
    // 于是"别的视频的录音一个都不少"验的是一个压根不存在的文件
    await save(window, { videoId: 'NQSjGEYAbJE', unitIndex: 0, bytes: blob(200) })
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })

    // 换到 B（于是删 A 的时候它不是"正在播的那个"，这条路更简单）
    await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=NQSjGEYAbJE')
    await window.getByTestId('load-button').click()
    await expect(window.getByTestId('library-item')).toHaveCount(2)

    await enableRecording(window)
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    await window.getByTestId('settings-close').click()
    await expect(window.getByTestId('record-limit-notice')).toBeVisible()

    // 在视频库里勾掉 A 并删除（走确认框那条真实的路）
    await window
      .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
      .getByTestId('library-check')
      .check()
    await window.getByTestId('library-remove').click()
    await window.getByTestId('library-confirm-ok').click()
    await expect(window.getByTestId('library-item')).toHaveCount(1)

    // A 的录音没了，B 的还在
    expect(existsSync(join(recordingsDir(userDataDir), VIDEO))).toBe(false)
    expect(readdirSync(join(recordingsDir(userDataDir), 'NQSjGEYAbJE'))).toEqual(['0.wav'])

    // 占用立刻降到只剩 B 那条 → 不满了 → 提示条自己消失、录音恢复
    await expect.poll(async () => (await usage(window)).bytes).toBe(200)
    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)
    expect((await save(window, { videoId: 'NQSjGEYAbJE', unitIndex: 1, bytes: blob(100) })).ok).toBe(
      true,
    )
  })

  /**
   * 录音**关着**的人不该看到这条提示条。
   *
   * 他盘上可能确实躺着超过上限的旧录音，但**没有任何东西正在被拒**——
   * 这时候横一条"需要清理后才能继续录音"是纯噪音，还会把他推去删掉
   * 自己还想留着的录音。要清理，设置页一直都在。
   */
  test('录音关着时不弹提示条，但设置页照样显示占用和删除按钮', async ({ window }) => {
    await save(window, { unitIndex: 0, bytes: blob(LIMIT_500MB + 500) })

    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-enabled', 'false')

    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)
    // §6.7 最后一行：占用和「清理全部录音」始终显示，和上限、和录不录都无关
    await expect(window.getByTestId('record-usage')).toBeVisible()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-count', '1')
    await expect(window.getByTestId('record-clear')).toBeEnabled()
  })
})

/**
 * **带着历史数据启动**（v2-M4 §6.7 的"启动时也检查一次"）。
 *
 * 这一组和上面那些的区别只有一个，但很要紧：录音是在**应用启动之前**就
 * 躺在 userData 里的（`seedRecordings`，见 fixtures.ts）。
 * 上面那些用例都是"先存、再去设置页开开关"，走的是**开关那一下顺带读占用**
 * 那条路；而真实用户是昨天录满的、今天打开应用——那条路上没有任何开关被动过，
 * 占用只能来自启动时那一次读（player.ts 的 loadShadowConfig）。
 *
 * 漏了这条路的后果：用户打开应用，界面上一切如常（录音开关亮着「已开启 ✓」），
 * 而每一句都在被主进程拒掉。
 */
test.describe('一启动就已经满了', () => {
  // 上限 100MB 那一档缩成 20KB；种 3 条 × 8KB = 24KB，开着录音
  test.use({
    recordMaxBytes: '20480,40960,81920,0',
    seedRecordings: { files: 3, bytesEach: 8192, maxBytes: 100 * 1024 * 1024 },
  })

  test('什么开关都不碰：提示条直接在，而且新录音真的存不进去', async ({ window }) => {
    // ⚠️ 这一条的全部重点是"没有任何前置操作"——没开设置页、没点开关、没加载视频
    await expect(window.getByTestId('record-limit-notice')).toBeVisible()
    await expect(window.getByTestId('record-limit-text')).toContainText('24 KB')
    await expect(window.getByTestId('record-limit-text')).toContainText('20 KB')

    // 主进程那一侧也是从第一句就拒（放行记号不过夜，§6.7）
    const res = await save(window, { unitIndex: 99, bytes: [1, 2, 3, 4] })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')

    // 种进去的三条一条不少（启动时的对账没把它们当成残留清掉）
    expect((await usage(window)).count).toBe(3)
    expect((await list(window)).map((e) => e.unitIndex)).toEqual([0, 1, 2])
  })

  test('跟读栏的标记一起来就说"已暂停"，不说"正在录"', async ({ window }) => {
    await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=UF8uR6Z6KLc')
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await window.getByTestId('shadow-toggle').click()

    const badge = window.getByTestId('record-badge')
    await expect(badge).toContainText('空间已满')
    await expect(badge).not.toContainText('正在录')
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-record-full',
      'true',
    )
  })
})

/**
 * 断句真的变了之后，旧录音的入口消失（§6.4 最后一条，第 5 步的失效判定）。
 *
 * 上面「全文里的麦克风图标」那一组是**假装**断句变了（存录音的时候就把 text
 * 写成别的内容）。这一条走的是**真实那条路**：在设置页改「断句停顿」，
 * 重新加载视频 → 主进程拿新参数重切 → 句子编号和文本整体错位。
 * 两条都要有：假装那条能精确地只错一句（验判据本身），真实这条验的是
 * "这条路真的会让它失效"——而真机上用户就是这么触发的（调参数 / 重新补标点）。
 */
test.describe('断句参数改了之后', () => {
  const URL_A = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

  /**
   * ⚠️ **这一组必须用没补标点的字幕**（实测，2026-10-16）。
   *
   * 同一份替身，把「断句停顿」从 150 调到 2000：
   *   · 补过标点 → 150/500/1000/2000 **全是 27 句**（断句由标点主导，
   *     pauseMs 只在"一个长句需要切开"时才用得到）；
   *   · 没补标点 → 150→14、500→14、1000→**7**、2000→5。
   *
   * 也就是说：**真机上对一个已补标点的视频调 pauseMs，旧录音不会失效**
   * （断句压根没变，图标照常在——而这是对的，§6C ⑪：这一句没变就仍然有效）。
   * 想在真机上触发失效判定，得点「重新补标点」让文本本身变。
   * 用补过标点的替身写这一组的话，断言会在一个什么都没重切的视频上假绿。
   */
  test.use({ punctuate: false })

  const openA = async (window: Page) => {
    await window.getByTestId('url-input').fill(URL_A)
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
  }

  /** 把断句停顿设成 pauseMs，重新加载，返回当前所有单元 */
  async function segmentAt(window: Page, pauseMs: number) {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill(String(pauseMs))
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute(
      'data-pause-ms',
      String(pauseMs),
    )
    await window.getByTestId('settings-close').click()
    await openA(window)
    return window.getByTestId('sentence').evaluateAll((els) =>
      els.map((el) => ({
        startMs: Number(el.getAttribute('data-start-ms')),
        endMs: Number(el.getAttribute('data-end-ms')),
        text: (el.textContent ?? '').trim(),
      })),
    )
  }

  const icon = (window: Page, index: number) =>
    window.locator(`[data-testid="record-icon"][data-index="${index}"]`)

  /**
   * ⚠️ 这条用例**自己算出**哪些编号真的错位了、哪些恰好没变，
   * 然后两边各钉一条。写死编号的话（比如"第 0 句该失效"）会很脆：
   * 实测把 500 调到 1000 之后，**前四句一个字都没变**（合并发生在后面），
   * 于是"图标全消失"那种断言会红，而产品行为完全正确（§6C ⑪：
   * 这一句没变就仍然有效，不该因为参数动过就把好录音一律作废）。
   */
  test('改断句停顿 → 重新加载：对不上的图标消失，恰好没变的那一句还在', async ({ window }) => {
    await openA(window)
    const before = await segmentAt(window, 500)
    const after = await segmentAt(window, 1000)

    // 断句真的变了（14 → 7）。不验这一步，后面的断言会在一个
    // 什么都没重切的视频上假绿
    expect(after.length, '断句参数改了之后单元数该变').not.toBe(before.length)

    const stillSame = (i: number) =>
      after[i]?.text === before[i].text && after[i]?.startMs === before[i].startMs
    const changed = before.map((_, i) => i).filter((i) => !stillSame(i))
    const same = before.map((_, i) => i).filter(stillSame)
    // 两边都得有东西，否则这条用例只验到一半
    expect(changed.length, '该有错位的句子').toBeGreaterThan(0)
    expect(same.length, '该有恰好没变的句子').toBeGreaterThan(0)

    const [badA, badB] = [changed[0], changed[1] ?? changed[0]]
    const good = same[0]

    // 回到 500，按"用户当时录的那一句"存三条（两条将来会失效、一条不会）
    await segmentAt(window, 500)
    for (const i of new Set([badA, badB, good])) {
      await save(window, {
        unitIndex: i,
        bytes: [82, 73, 70, 70, 1, 2, 3, 4],
        text: before[i].text,
        startMs: before[i].startMs,
        endMs: before[i].endMs,
      })
    }
    // 重新加载一次让索引被读回来，三条都该有图标
    await openA(window)
    await expect(icon(window, badA)).toBeVisible()
    await expect(icon(window, good)).toBeVisible()

    await segmentAt(window, 1000)

    // 错位的那两条：图标没了，停到那一句上三个按钮也不出现
    await expect(icon(window, badA)).toHaveCount(0)
    await expect(icon(window, badB)).toHaveCount(0)
    // 恰好没变的那一条：照常能听（§6C ⑪）
    await expect(icon(window, good)).toBeVisible()

    // ⚠️ 录音**一条都没被删**：失效是"判断"，不是"清理"。
    // 用户把参数调回去还能听回来（下面那一步就验这个）
    expect((await list(window)).length).toBe(new Set([badA, badB, good]).size)

    // 调回 500 → 又对得上了
    await segmentAt(window, 500)
    await expect(icon(window, badA)).toBeVisible()
    await expect(icon(window, badB)).toBeVisible()
    await expect(icon(window, good)).toBeVisible()
  })
})

/**
 * 文案与版面截图（v2-M4 §6.1 / §6.5 / §6.7）。
 *
 * 四处要给人读的地方：设置页那一组（含隐私说明、四档上限、已占用）、
 * 到顶的提示条、「清理」的确认弹窗、跟读栏那个"录音已暂停"的徽标。
 *
 * ## 为什么这一组**不用** SHADOW_RECORD_MAX_BYTES
 *
 * 测试缝会把上限缩成 KB 量级，于是提示条上写的是"达到你设置的上限 4 KB"，
 * 而设置页那四个档位高亮的仍是「500 MB」——截图上这两个数**互相打脸**，
 * 读文案的人没法判断哪个才是产品真实的样子。
 *
 * 所以这里反过来：**种 105 MB 真录音 + 上限选 100 MB 那一档**（都是真实值），
 * 一个测试缝都不用。写 105MB 进临时目录只要几百毫秒，而截图上每一个数
 * 都是用户真会看到的（"已占用 105 MB（21 句）"、"达到你设置的上限 100 MB"）。
 *
 * 断言和截图一起留着：光截图的用例退化成"永远绿"，而这几句话是
 * §6.5 的隐私承诺和 §6.7 的上限说明，改坏了必须有人拦住。
 */
test.describe('文案截图', () => {
  test.use({
    // 21 × 5MB = 105MB，刚好越过 100MB 那一档
    seedRecordings: { files: 21, bytesEach: 5 * 1024 * 1024, maxBytes: 100 * 1024 * 1024 },
  })

  /** 把某个元素单独截下来（整页截图里这些控件太小，读不清文字） */
  async function shotOf(window: Page, testId: string, name: string) {
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    const path = join(SCREENSHOT_DIR, `${name}.png`)
    await window.getByTestId(testId).screenshot({ path })
    return path
  }

  test('提示条 / 设置页 / 确认弹窗 / 已暂停徽标：文案与版面', async ({ window }) => {
    // ── 1. 提示条（一启动就在，什么都不用点）──
    const notice = window.getByTestId('record-limit-notice')
    await expect(notice).toBeVisible()
    await expect(window.getByTestId('record-limit-text')).toContainText('录音已占用 105 MB')
    await expect(window.getByTestId('record-limit-text')).toContainText('上限 100 MB')
    await expect(window.getByTestId('record-limit-text')).toContainText('需要清理后才能继续录音')
    await shotOf(window, 'record-limit-notice', 'record-limit-notice')

    // ── 2. 设置页「录音最多占用」那一行 ──
    await window.getByTestId('settings-open').click()
    const group = window.getByTestId('record-settings')
    await expect(group).toBeVisible()
    // 隐私承诺（§6.5）：存在哪、会不会上传、怎么删，三件事都要说到
    await expect(window.getByTestId('record-privacy')).toContainText('只保存在本机')
    await expect(window.getByTestId('record-privacy')).toContainText('不会上传')
    await expect(window.getByTestId('record-usage')).toHaveText('105 MB')
    await expect(group).toHaveAttribute('data-count', '21')
    await expect(window.getByTestId('record-full-hint')).toContainText('新录音不会再保存')
    await expect(window.getByTestId(`record-max-${100 * 1024 * 1024}`)).toHaveAttribute(
      'data-selected',
      'true',
    )
    await shotOf(window, 'record-settings', 'record-settings-group')
    await window.getByTestId('settings-close').click()

    // ── 3. 「清理」的确认弹窗 ──
    await window.getByTestId('record-limit-clean').click()
    const modal = window.getByTestId('record-cleanup')
    await expect(modal).toBeVisible()
    await expect(window.getByTestId('record-cleanup-text')).toContainText('全部 21 句录音（105 MB）')
    await expect(window.getByTestId('record-cleanup-text')).toContainText('找不回来')
    await expect(window.getByTestId('record-cleanup-note')).toContainText('只删录音')
    await shotOf(window, 'record-cleanup', 'record-cleanup-modal')
    // 不真删：这条用例是来读文案的
    await window.getByTestId('record-cleanup-cancel').click()
    await expect(modal).toHaveCount(0)

    // ── 4. 跟读栏那个"录音已暂停"的徽标 ──
    // 「取消」掉提示条，于是徽标成了唯一的迹象（§6.7 第 5 条就是这个场景）
    await window.getByTestId('record-limit-cancel').click()
    await expect(notice).toHaveCount(0)

    await window.getByTestId('url-input').fill('https://www.youtube.com/watch?v=UF8uR6Z6KLc')
    await window.getByTestId('load-button').click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
    await window.getByTestId('shadow-toggle').click()
    await expect(window.getByTestId('record-badge')).toContainText('录音已暂停：空间已满')
    await shotOf(window, 'shadow-bar', 'record-paused-badge')
  })
})
