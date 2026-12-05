import type { MicFailureKind } from '@shared/mic'
import { toVadEngineOptions } from '@shared/vad-config'
import type { ShadowVadConfig } from '@shared/types'
/**
 * ⚠️ 这两个**必须**走 Vite 的 `?url`，不能放 public/。见下方「资源怎么解析」。
 *
 * 走相对路径而不是包名 `onnxruntime-web/dist/...`：那个包的 `exports` 字段
 * 没有导出 dist 下的文件，用包名会被 Vite 拒绝——
 *   `Missing "./dist/ort-wasm-simd-threaded.mjs" specifier in "onnxruntime-web" package`
 * 相对路径绕开 exports 解析，dev 与打包都能拿到。
 */
import ortMjsUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url'
import ortWasmUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url'

/**
 * 麦克风 + `@ricky0123/vad-web` 的薄封装（v1-M5，承接 M4 的 spike）。
 *
 * 这一层**只管"有没有人在说话"**，不认识跟读单元、不认识播放器。
 * 什么时候该续播由 shared/shadow-vad.ts 那个纯状态机决定——
 * 它跑在 node 里、拿假事件驱动，不需要麦克风就能测。
 *
 * ## 三处容易静默失败的地方（M4 逐个验过，别回退）
 *
 * 1. **权限**。Electron 默认静默拒绝 `getUserMedia`；主进程要
 *    `setPermissionRequestHandler` 放行 media（见 electron/main/index.ts）。
 *    macOS 还有第二道闸：Info.plist 缺 NSMicrophoneUsageDescription 时
 *    连弹窗都不弹。两道都过了才拿得到流。
 * 2. **资源路径**。vad-web 默认按相对路径找模型和 AudioWorklet，找不到时
 *    很多示例会退去 CDN——打包后必挂（CSP 不允许外部来源，离线也拉不到）。
 *    解析方式见下方「资源怎么解析」，dev 与打包**走同一套**。
 * 3. **线程**。ort-web 的多线程要页面 cross-origin isolated（COOP/COEP），
 *    我们没开；不显式设 numThreads=1 的话它会尝试起 worker 然后失败。
 *
 * ## 资源怎么解析（dev 与打包同一套，别拆成两套）
 *
 * 四个文件按**加载方式**分成两类，分界线不是"dev/打包"，而是
 * **"浏览器直接取" 还是 "被 Vite 处理的 import()"**：
 *
 * | 文件 | 谁去加载 | 放哪 |
 * |---|---|---|
 * | `silero_vad_v5.onnx` | `fetch()` | `public/vad/` |
 * | `vad.worklet.bundle.min.js` | `audioWorklet.addModule()` | `public/vad/` |
 * | `ort-wasm-simd-threaded.mjs` | ort 内部 `import()` | **Vite `?url`** |
 * | `ort-wasm-simd-threaded.wasm` | ort 内部 fetch | **Vite `?url`** |
 *
 * 前两个是浏览器层面的普通请求，Vite dev server 照常伺服 `public/`，
 * 打包后由本地 http 伺服 `out/renderer/`——两边都对。
 *
 * 后两个不行：**ort 是用 `import()` 去加载那个 `.mjs` 的**，而 Vite 的
 * import 分析会拦下指向 `public/` 的动态 import，dev 下直接报
 *   `Failed to load url /vad/ort-wasm-simd-threaded.mjs ... This file is in /public
 *    and ... should not be imported from source code`
 * 接着 ort 报 `no available backend found`。构建产物没有这道分析，所以**只在 dev 挂**。
 * 交给 Vite 自己管（`?url`）之后：dev 时它从 node_modules 伺服，打包时 emit 到
 * assets/ 并改写 URL。**同一行代码，两种模式都对**。
 */

/**
 * 开发构建判据。
 *
 *   · `import.meta.env.DEV`      —— `electron-vite dev` 时为 true
 *   · `MODE === 'development'`   —— `electron-vite build --mode development`
 *
 * 两个都是 Vite 在编译期**替换成字面量**的，所以正式打包（production）下
 * 整个表达式折成 `false`，下面那段测试缝连同 `__vadTestStream` 这个名字
 * 一起被摇掉——生产产物里**搜不到**它。这一点有测试钉着（tests/e2e/vad-build.spec.ts）。
 */
const DEV_BUILD = import.meta.env.DEV || import.meta.env.MODE === 'development'

/**
 * 降级的三个原因。界面要据此说人话，而不是甩一句 DOMException。
 *
 * 类型和**文案**都在 `shared/mic.ts`：文案要按"自动跟读 / 录音"两种用途
 * 分别说（§6.2），而那种分支多、全是文字的东西该有单测——
 * 这个文件顶上有 Vite 专用的 `?url` import，vitest 里 import 不进来。
 */
export type VadFailureKind = MicFailureKind

export class VadUnavailable extends Error {
  constructor(
    readonly kind: VadFailureKind,
    readonly detail: string,
  ) {
    super(detail)
    this.name = 'VadUnavailable'
  }
}

export interface VadEngineCallbacks {
  onSpeechStart(): void
  /**
   * 这一段话说完了。
   *
   * @param audio 这一段话的音频（16kHz、Float32、单声道）——**vad-web 原生就带**，
   *   v1 在这里把它丢掉了（`onSpeechEnd: () => callbacks.onSpeechEnd()`）。
   *   v2-M4 的跟读录音就长在它上面，所以这里原样透传（§6.2）。
   *
   *   可选是因为**这一层不保证一定有音频**：将来换判定源、或者引擎某个
   *   版本在某条路上不给音频时，自动跟读（只关心"说完了"）必须照常工作。
   *   状态机 `shared/shadow-vad.ts` 一个字都不认识音频，只有接线层
   *   `src/store/player.ts` 收集它——分工见 §6.2。
   *
   *   **句首 / 句尾的留白不在这里加**：vad-web 交回来的这段音频已经包含
   *   `preSpeechPadMs`（库默认 800ms，我们从没覆盖过）和 redemption 期间的
   *   约 400ms 尾巴。真机听下来不够的话，加的是 `preSpeechPadMs`——
   *   它只影响交回来的音频长度，不影响 speech-start / speech-end 的触发时刻，
   *   因此不动自动跟读的手感（BACKLOG #22、TDD §12）。
   */
  onSpeechEnd(audio?: Float32Array): void
  onMisfire(): void
  /**
   * 建好之后才出的事：用户在系统设置里把权限收回去、麦克风被拔掉。
   *
   * 必须有这条回调。`arm()` 是在"停在句末"那一刻才真正去开麦的，
   * 那时候失败没有任何调用方在 await 它——不往回报的话，
   * 表现是"自动跟读从某一句开始就不灵了"，而界面上一切正常。
   */
  onFailure(kind: VadFailureKind, detail: string): void
}

export interface VadEngine {
  /** 开始听（进入"等你开口"时调） */
  arm(): Promise<void>
  /** 停止听。vad-web 的默认 pauseStream 会**停掉音轨**，系统的麦克风指示灯随之熄灭 */
  disarm(): Promise<void>
  /** 改了灵敏度/静音阈值，不必重建模型 */
  setConfig(config: ShadowVadConfig): void
  destroy(): Promise<void>
}

/** vad-web 的实例类型没导出得很干净，这里只用到这四个成员 */
interface Vad {
  start: () => Promise<void>
  pause: () => Promise<void>
  destroy: () => Promise<void>
  setOptions: (update: Record<string, unknown>) => void
}

/**
 * 先单独要一次麦克风，**只为把错误分开**。
 *
 * 合在 MicVAD 里要的话，"权限被拒"和"模型加载失败"都只会得到一句含糊的报错，
 * 而这两件事给用户的下一步完全不同（去系统设置开权限 vs 这机器上就是用不了）。
 * 探完就把音轨停掉：真正的流由 vad-web 在 `arm()` 时自己取。
 */
async function probeMicrophone(): Promise<void> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach((t) => t.stop())
  } catch (e) {
    throw classify(e)
  }
}

/** getUserMedia 的 DOMException 名字 → 我们能对用户说清楚的三类 */
function classify(e: unknown): VadUnavailable {
  if (e instanceof VadUnavailable) return e
  const name = e instanceof Error ? e.name : ''
  const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e)

  // 用户拒了权限，或系统那道闸没过（macOS 缺 NSMicrophoneUsageDescription 就是这个）
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new VadUnavailable('permission', detail)
  }
  // 这台机器上压根没有输入设备（接着外接显示器的台式机很常见），或者被拔了
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') {
    return new VadUnavailable('device', detail)
  }
  return new VadUnavailable('init', detail)
}

/**
 * 建一个 VAD 引擎。**失败一律抛 `VadUnavailable`**，调用方据此降级为手动。
 *
 * 建好之后是**不监听**状态（`startOnLoad: false`）：模型加载好摆在那儿，
 * 真正开麦是 `arm()` 的事。这样第一句跟读不用为加载模型干等两秒，
 * 而"只在暂停等跟读时监听"（TDD §3.3）也没有被破坏——
 * 播放时麦克风是关的，视频自己的声音不可能被当成用户在说话。
 */
export async function createVadEngine(
  config: ShadowVadConfig,
  callbacks: VadEngineCallbacks,
): Promise<VadEngine> {
  /**
   * 测试缝：自动化验证时从这里塞一段**已知内容的语音流**进来。
   *
   * 为什么需要它：Chromium 的 `--use-file-for-fake-audio-capture` 在 Electron 下
   * 不生效（实测帧照常流动，但内容恒为静音），于是"模型到底认不认得出人声"
   * 这一步没法自动验证——只能靠人对着麦克风说话。
   *
   * **只在开发构建里存在**（见 DEV_BUILD）。生产产物里整段被摇掉。
   */
  const injected = DEV_BUILD
    ? (window as { __vadTestStream?: MediaStream }).__vadTestStream
    : undefined

  if (!injected) await probeMicrophone()

  let vad: Vad
  try {
    const { MicVAD } = await import('@ricky0123/vad-web')

    vad = (await MicVAD.new({
      // 模型与 worklet：浏览器直接取，public/vad/ 两种模式都伺服得到
      baseAssetPath: '/vad/',
      model: 'v5',
      // 我们自己决定什么时候开麦，见上面的注释
      startOnLoad: false,
      ...toVadEngineOptions(config),
      // 注入的测试流是别人拥有的，停掉就再也拿不回来了；真实流走 vad-web 的默认
      // 实现（pause 停音轨、resume 重新 getUserMedia），麦克风指示灯才会如实熄灭。
      ...(injected
        ? {
            getStream: async () => injected,
            pauseStream: async () => {},
            resumeStream: async () => injected,
          }
        : {}),
      ortConfig: (ort) => {
        // 没开 COOP/COEP，多线程起不来；不写死 1 的话 ort 会试着起 worker 再失败
        ort.env.wasm.numThreads = 1
        /**
         * ⚠️ 覆盖 vad-web 刚写进去的 `onnxWASMBasePath`。
         * 它只接受一个**前缀**，而我们需要的是 Vite 给出的两个具体 URL
         * （dev 指向 node_modules，打包后指向 assets/ 里的哈希文件名）。
         * ortConfig 在 vad-web 设完 wasmPaths **之后**才调用，所以这里能覆盖掉。
         */
        ort.env.wasm.wasmPaths = { mjs: ortMjsUrl, wasm: ortWasmUrl }
      },
      onSpeechStart: () => callbacks.onSpeechStart(),
      // ⚠️ 带上 audio。v1 这里是 `() => callbacks.onSpeechEnd()`，
      // 把 vad-web 原生给的那段音频丢掉了（§6.2）
      onSpeechEnd: (audio: Float32Array) => callbacks.onSpeechEnd(audio),
      onVADMisfire: () => callbacks.onMisfire(),
    })) as unknown as Vad
  } catch (e) {
    throw classify(e)
  }

  /**
   * arm / disarm 都是 async，而句子切换可能比它们完成得还快
   * （自动续播 → 下一句停下 → 再次 arm）。不串起来的话两个 start 会交错，
   * vad-web 内部的 `listening` 标志和音轨状态就对不上了——
   * 表现是"某一句之后麦克风再也不开了"，而且完全没有报错。
   */
  let queue: Promise<void> = Promise.resolve()
  const serialize = (op: () => Promise<void>): Promise<void> => {
    queue = queue.then(op, op)
    return queue
  }

  let destroyed = false
  /**
   * 有没有真正开过一次麦。
   *
   * `startOnLoad: false` 下 `MicVAD.new` 只加载模型，AudioContext 和
   * AudioWorklet 要到第一次 `start()` 才建。而 vad-web 的 `destroy()`
   * **会先 `getAudioInstances()`**，那几个还是 null 时直接抛
   * `MicVAD has null stream, audio context, or processor adapter`。
   * 也就是说"开了自动跟读、还没读到句末就关掉"这条最普通的路径
   * 会炸在 destroy 里。所以记一笔，没开过就不去 destroy。
   */
  let everStarted = false

  return {
    arm: () =>
      serialize(async () => {
        if (destroyed) return
        try {
          await vad.start()
          everStarted = true
        } catch (e) {
          /**
           * 到这儿一般是权限被中途收回，或设备被拔掉。
           * ⚠️ vad-web 会把自己置成 `errored`，**那是个终态**：
           * 之后再 start 只会打一行日志然后什么都不做。所以不能只吞掉错误
           * 等下一句重试——必须往上报，由调用方降级成手动。
           */
          callbacks.onFailure(classify(e).kind, String(e))
        }
      }),

    /**
     * `pause()` 会顺带 reset vad-web 内部的 frame processor，
     * 所以下一句开始时不会残留上一句的半个判定——
     * "换句要重置"这件事在这一层是白拿的，但状态机那层仍然自己再管一遍
     * （靠 `sync` 里的 unit 比较），两层都不指望对方。
     */
    disarm: () =>
      serialize(async () => {
        if (destroyed || !everStarted) return
        // 关麦失败不值得打扰用户（下一次 arm 会重新来过），但也不能变成
        // 未捕获的 rejection —— 那会在 E2E 里表现成"渲染进程抛异常"
        try {
          await vad.pause()
        } catch {
          /* 已经停了 */
        }
      }),

    setConfig: (next) =>
      vad.setOptions(toVadEngineOptions(next) as unknown as Record<string, unknown>),

    destroy: () =>
      serialize(async () => {
        if (destroyed) return
        destroyed = true
        if (!everStarted) return
        try {
          await vad.destroy()
        } catch {
          /* 拆的时候已经半坏了也没关系，反正不再用它 */
        }
      }),
  }
}
