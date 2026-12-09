/**
 * 麦克风拿不到时**对用户说什么**（v2.2 手动录音）。
 *
 * ## 为什么单独一个 shared 模块
 *
 * 这几句话"分支不多、全是文字"，恰恰最该有单测；而开麦的那段代码
 * （src/recorder/mic.ts）碰的是浏览器的媒体接口，vitest（node 环境）跑不了。
 * 文案放在这里，两边都够得着。
 *
 * ## 每一句都说三件事
 *
 * 原因、后果（**这一句没有录下来**——用户最怕的是以为录了其实没录）、下一步。
 * v2.1 还要按"自动跟读 / 跟读录音"两种用途分开说；自动跟读删掉之后，
 * 要麦克风的只剩"按回车录音"这一件事，文案也就只有一套。
 */

/** 拿不到麦克风的三个原因。界面要据此说人话，而不是甩一句 DOMException */
export type MicFailureKind = 'permission' | 'device' | 'init'

const MESSAGE: Record<MicFailureKind, string> = {
  permission:
    '没有麦克风权限，这一句没有录下来。到「系统设置 → 隐私与安全性 → 麦克风」里允许 EchoMate，再按回车录音。',
  device: '没找到可用的麦克风，这一句没有录下来。接上麦克风后再按回车。',
  init: '麦克风没能启动，这一句没有录下来。再按一次回车试试。',
}

export function micFailureMessage(kind: MicFailureKind): string {
  return MESSAGE[kind]
}

/** 录着录着麦克风没了（被拔掉、权限被收回）。已经录到的那一段照样存下来 */
export const MIC_LOST_MESSAGE = '麦克风中途断开了，录音到此为止。已经录到的部分保存下来了。'
