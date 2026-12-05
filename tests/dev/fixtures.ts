import { test as base, _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { createServer, type ViteDevServer } from 'vite'

/**
 * 在**真正的 Vite dev server** 下跑的冒烟层（L3-dev）。
 *
 * 为什么非要单独一层：`npm run e2e` 跑的是 `npm run build` 出来的产物，
 * 而 dev 和构建产物走的是**两条不同的加载路径**——
 * dev 有 Vite 的 import 分析与模块改写，构建产物只是一堆静态文件。
 *
 * 这道差别已经咬过一次：VAD 的 ort `.mjs` 放在 `public/` 下，
 * 构建产物一切正常，dev 下 Vite 直接拒绝
 * （"This file is in /public and should not be imported from source code"），
 * 于是 `no available backend found`。**只测构建产物的话，这类问题一次都抓不到。**
 *
 * 这一层刻意只放"两种模式可能不一样"的用例——资源解析、模块加载。
 * 业务行为仍归 tests/e2e。
 */

const ROOT = resolve(import.meta.dirname, '../..')

export const test = base.extend<{
  /**
   * 换一份字幕替身。默认那份没有 `>>`，验不到 R0 的自动跟读行为（v2-M1）。
   * 和 tests/e2e 的同名选项一个意思，只是这一层跑的是真实 VAD。
   */
  captions: { path: string; source?: 'auto' | 'manual' } | null
  /**
   * 录音空间上限的测试缝（§6.7 的 `SHADOW_RECORD_MAX_BYTES`，**只有主进程读**）。
   * 和 tests/e2e 的同名选项一个意思。这一层用它验的是**真实语音**路径：
   * 真的录了一句、真的越线、下一句真的没落盘。
   */
  recordMaxBytes: string | null
  vite: ViteDevServer
  userDataDir: string
  app: ElectronApplication
  window: Page
}>({
  captions: [null, { option: true }],
  recordMaxBytes: [null, { option: true }],

  /**
   * 起一个和 `electron-vite dev` 等价的渲染进程 dev server。
   *
   * ⚠️ 这里把 renderer 配置**重写了一遍**，而不是复用 electron.vite.config.ts。
   * 试过两条复用的路，都不通：
   *   · 把配置文件丢给 `createServer` —— electron-vite 的配置是
   *     `{ main, preload, renderer }` 三段式，普通 Vite 读不懂，
   *     `@shared` 别名整个丢掉，页面白屏报 `Failed to resolve import "@shared/shadow"`。
   *   · import 进来取 `.renderer` 段 —— 那个文件用了 `__dirname`，
   *     在 ESM 下直接 `ReferenceError`。
   *
   * 所以只能重写。**两边跑偏的风险由这一层自己兜住**：别名或插件一旦对不上，
   * 页面会白屏，下面的用例立刻全红——不会悄悄过去。
   * 改 electron.vite.config.ts 的 renderer 段时，记得同步这里。
   */
  vite: async ({}, use) => {
    const server = await createServer({
      configFile: false,
      mode: 'development',
      root: join(ROOT, 'src'),
      plugins: [react()],
      resolve: { alias: { '@shared': resolve(ROOT, 'shared') } },
      server: { port: 0, strictPort: false },
      logLevel: 'error',
    })
    await server.listen()
    await use(server)
    await server.close()
  },

  userDataDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'shadow-dev-'))
    await use(dir)
    rmSync(dir, { recursive: true, force: true })
  },

  app: async ({ vite, userDataDir, captions, recordMaxBytes }, use) => {
    const url = vite.resolvedUrls?.local[0]
    if (!url) throw new Error('Vite dev server 没有给出地址')

    const env: Record<string, string> = {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      // 自动跟读要先有跟读单元才谈得上"停在句末等你开口"。
      // 用和 tests/e2e 同一份字幕替身，离线、确定性。
      SHADOW_FIXTURE_CAPTIONS: join(ROOT, 'tests', 'fixtures', 'stanford-en.json3'),
      // 这一层不验补标点，也不该因为没配 LLM 而变慢或变红
      SHADOW_PUNCTUATE: '0',
      /**
       * 词典替身。
       *
       * ⚠️ **v2.1-M4-1 起它不再是"必须设"了**，这里留着只是保险。
       * 原来的理由是：`createDictionarySource()` 在 `registerLookupIpc` 里
       * **启动时就被调用**，网络闸开着又没有替身的话，应用会在 IPC 注册那一步
       * 直接抛错、窗口都出不来，而所有用例只会表现成"等某个元素超时"。
       * M4-1 摘掉 `lookup:query` 之后那一行也跟着没了（它只喂那条 JSON 老路），
       * 于是**产品代码里已经没有人构造词典的网络真身**。
       *
       * 所以"启动时就构造真身"现在只剩一处：上面那行
       * `SHADOW_FIXTURE_CAPTIONS` 管的 `createCaptionsSource()`。
       * LLM 不在此列——它走 `providerFactory` 懒构造，用到才建。
       * 在线真人发音（原 `createAudioSource`）v2.1-M7-5e 整个删了（ADR-8），也不在此列。
       */
      SHADOW_FAKE_DICT: '1',
      // 主进程见到它就去连 dev server，而不是加载 out/renderer——
      // 这正是 `electron-vite dev` 的做法
      ELECTRON_RENDERER_URL: url.replace(/\/$/, ''),
      NODE_ENV: 'development',
      // 代码层网络闸（v2 §2.1）。这一层验的是 VAD 的资源加载，一次外网都不该打；
      // 它也没有 @live 用例，所以直接写死开着
      SHADOW_NO_NETWORK: '1',
    }

    /**
     * 合成麦克风。**没有它这一层就是碰运气**：
     * 开发机上只要没插麦克风（比如接着外接显示器的 Mac mini），
     * `getUserMedia` 直接 NotFoundError，测试红的是"这台机器没麦克风"，
     * 不是"VAD 挂了"——而这两件事在报错里长得一模一样。
     *
     * ⚠️ 只给**设备**，给不了**我们指定的内容**：`--use-file-for-fake-audio-capture`
     * 在 Electron 下不生效（v1-M4 实测：帧照常以 31/s 流动，内容恒为静音）。
     *
     * ⚠️ **但这个合成设备本身并不是全静音**（v2-M4 实测，2026-10-15）。
     * 它会周期性地发出一点动静，足以把 Silero 推到 `speech-start`，
     * 实测相位序列是 `wait_speech → speaking → wait_speech → timed_out`：
     * 那一下**以 misfire 收场**（够不着 `VAD_MIN_SPEECH_MS` 的 400ms），
     * 所以它**不会**产生 `onSpeechEnd`、不会带回音频、也不会录下任何东西。
     * 两条推论，写测试时都用得上：
     *   · 光断言"走到了 speaking"是会**假绿**的，必须断言走完整条路
     *     （自动续播 / 录音落盘）；
     *   · 反过来，录音相关的断言不会被这个设备污染——没有 speech-end 就没有录音。
     *
     * 要验"认不认得出人声"得自己造素材：见下面的 `injectSpeech()`（v2-M4 §6.6）。
     *
     * 不加 `--use-fake-ui-for-media-stream`：授权与否交给主进程那个
     * `setPermissionRequestHandler` 决定，和线上同一条路。
     */
    // 没给就真的不设：主进程照用户选的档位走（默认 500MB），和线上一个字不差
    if (recordMaxBytes !== null) env.SHADOW_RECORD_MAX_BYTES = recordMaxBytes
    else delete env.SHADOW_RECORD_MAX_BYTES

    if (captions) {
      env.SHADOW_FIXTURE_CAPTIONS = captions.path
      if (captions.source) env.SHADOW_FIXTURE_SOURCE = captions.source
      else delete env.SHADOW_FIXTURE_SOURCE
    }

    const app = await _electron.launch({
      args: [ROOT, '--use-fake-device-for-media-stream'],
      cwd: ROOT,
      env,
    })
    await use(app)
    await app.close()
  },

  window: async ({ app }, use) => {
    const window = await app.firstWindow()
    await window.waitForLoadState('domcontentloaded')

    /**
     * 和 tests/e2e 一样把渲染进程的未捕获异常变成明确失败。
     *
     * 这一层尤其需要：VAD 的开关/拆卸全是 async，出错时既不影响当前画面、
     * 也不会让任何断言变红——只会在控制台里留一行没人看的 rejection，
     * 表现成"自动跟读偶尔不灵"。
     */
    const crashes: string[] = []
    window.on('pageerror', (e) => crashes.push(e.message))

    await use(window)

    if (crashes.length > 0) {
      throw new Error(`渲染进程抛出未捕获异常：\n${crashes.join('\n')}`)
    }
  },
})

export const expect = test.expect

// ---------------------------------------------------------------------------
// 真实语音注入（v2-M4 §6.6，第 1 步）
// ---------------------------------------------------------------------------

/**
 * 一段真实的合成语音，16kHz 单声道、约 1.7 秒。
 * 来历与再生成方式见 `scripts/make-speech-fixture.mjs`。
 */
export const SPEECH_FIXTURE = join(ROOT, 'tests', 'fixtures', 'speech-16k.wav')

export interface SpeechInjection {
  /** 这段语音有多长（毫秒）。断言录音时长时拿它当基准 */
  durationMs: number
  /**
   * 念出来。**resolve 的时刻是音频播完**，不是开始播——
   * 后面紧接着断言"检测到说完了"时才不会在语音还没放完就去量。
   *
   * @param repeats 念几遍。一句里多段语音（§6.2）就靠它造。
   * @param gapMs 两遍之间留多少静音。要被判成**同一句**的话，这个空隙必须
   *   落在 `redemptionMs`(400) 和 `silenceMs` 之间——比前者小会被当成一段，
   *   比后者大会被判成"这一句读完了"。
   */
  speak(options?: { repeats?: number; gapMs?: number }): Promise<void>
}

/**
 * 把一段**真实语音**接到 VAD 上（走 `window.__vadTestStream` 这条只在开发构建
 * 存在的测试缝，见 src/vad/engine.ts）。
 *
 * ⚠️ **必须在"开自动跟读 / 开录音"之前调用**：那条缝是在 `createVadEngine()`
 * 里读的，引擎建好之后再塞进来，它看的还是合成麦克风（恒静音）——
 * 用例会表现成"模型永远检测不到说话"，而注入代码看起来跑过了。
 *
 * 为什么不用 `--use-file-for-fake-audio-capture`：那个参数在 Electron 下不生效
 * （M4 实测：帧照常以 31/s 流动、内容恒为静音）。
 *
 * 做法是把 WAV 解成 AudioBuffer，接到 `MediaStreamAudioDestinationNode` 上，
 * 于是拿到一条**和真实麦克风同形状**的 MediaStream：不播时是静音帧
 * （正是模型要看到的"没人说话"），`speak()` 时是真实人声波形。
 */
export async function injectSpeech(
  window: Page,
  wavPath: string = SPEECH_FIXTURE,
): Promise<SpeechInjection> {
  const base64 = readFileSync(wavPath).toString('base64')

  const durationMs = await window.evaluate(async (b64) => {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)

    const ctx = new AudioContext()
    const buffer = await ctx.decodeAudioData(bytes.buffer)
    const destination = ctx.createMediaStreamDestination()

    const seam = window as typeof window & {
      __vadTestStream?: MediaStream
      __speak?: (options: { repeats: number; gapMs: number }) => Promise<void>
    }
    seam.__vadTestStream = destination.stream

    seam.__speak = ({ repeats, gapMs }) =>
      new Promise<void>((resolve) => {
        // 页面刚起来时 AudioContext 可能是 suspended；不 resume 的话
        // currentTime 不前进，这条流里一帧都不会走，而代码看起来全跑过了
        void ctx.resume().then(() => {
          let at = ctx.currentTime + 0.05
          for (let i = 0; i < repeats; i += 1) {
            const source = ctx.createBufferSource()
            source.buffer = buffer
            source.connect(destination)
            source.start(at)
            // 最后一遍播完才算念完
            if (i === repeats - 1) source.onended = () => resolve()
            at += buffer.duration + gapMs / 1000
          }
        })
      })

    return Math.round(buffer.duration * 1000)
  }, base64)

  return {
    durationMs,
    speak: ({ repeats = 1, gapMs = 0 } = {}) =>
      window.evaluate(
        (options) =>
          (
            window as typeof window & {
              __speak?: (o: { repeats: number; gapMs: number }) => Promise<void>
            }
          ).__speak!(options),
        { repeats, gapMs },
      ),
  }
}
