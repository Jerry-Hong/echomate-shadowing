/**
 * 麦克风拿不到时**对用户说什么**（v1 TDD §3.6 + v2-M4 §6.2）。
 *
 * ## 为什么单独一个 shared 模块
 *
 * 文案本来在 `src/vad/engine.ts` 里（`VAD_FAILURE_MESSAGE`），但那个文件
 * 顶上有两个 Vite 专用的 `?url` import，vitest（node 环境）根本 import 不进来——
 * 于是这几句话一个字都测不到。而 v2-M4 之后它们变复杂了：**同一个失败原因，
 * 按用途要说不同的话**。这种"分支多、全是文字"的东西恰恰最该有单测。
 *
 * ## 为什么要按用途分
 *
 * 麦克风有两个用途，可以单独开（§6.1 手动跟读也录）：
 *   · 自动跟读——听你读完了没有，用来替你按「继续」；
 *   · 跟读录音——把你读的存下来回听。
 *
 * 只开了录音的人看到"自动跟读不可用，已切换为手动"只会困惑：
 * 他从来没开过自动跟读，也没有什么东西被"切换"。反过来，只开自动跟读的人
 * 看到"录音不可用"也一样莫名其妙。所以必须分开说。
 */

/** 拿不到麦克风的三个原因。界面要据此说人话，而不是甩一句 DOMException */
export type MicFailureKind = 'permission' | 'device' | 'init'

/** 这一刻谁在要麦克风。两个都为 false 时压根不该去开麦 */
export interface MicNeed {
  /** 自动跟读（shadow.vad.enabled） */
  auto: boolean
  /** 跟读录音（shadow.record.enabled） */
  record: boolean
}

/** 原因那一半：麦克风为什么拿不到 */
const CAUSE: Record<MicFailureKind, string> = {
  permission: '没有麦克风权限',
  device: '没找到可用的麦克风',
  init: '语音检测启动失败',
}

/**
 * 后果那一半：**只说用户实际开着的那几样**。
 *
 * "已切换为手动"只在自动跟读那两种情况下出现——它描述的是
 * "本来会替你按继续，现在不会了"。只开录音时没有任何东西被切换，
 * 跟读本来就是手动的。
 */
function consequence(need: MicNeed): string {
  if (need.auto && need.record) return '自动跟读和跟读录音都不可用，跟读已切换为手动'
  if (need.auto) return '自动跟读不可用，已切换为手动'
  if (need.record) return '跟读录音不可用，这一句不会被录下来'
  // 谁都没开却失败了：不该发生（没人要麦就不会去开），但不能说一句空话
  return '麦克风不可用'
}

export function micFailureMessage(kind: MicFailureKind, need: MicNeed): string {
  return `${CAUSE[kind]}，${consequence(need)}。`
}
