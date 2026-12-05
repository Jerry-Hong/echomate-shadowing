import { findActiveUnitIndex } from './transcript'
import type { ShadowUnit } from './types'

/**
 * 影子跟读状态机的判断逻辑（TDD §7.3）。
 *
 *   IDLE → PLAYING ──到达 unit.endMs──▶ PAUSED_FOR_SHADOW
 *      ▲                                   │ 「继续」/ 空格
 *      └────────── 「重复本句」 ◀───────────┘
 *
 * 都是纯函数：播放器每 ~200ms 轮询一次位置，边界判断必须便宜且可离线测试。
 */

/** 播放位置是否已经越过当前跟读单元的末尾 */
export function reachedUnitEnd(units: ShadowUnit[], index: number, currentMs: number): boolean {
  const unit = units[index]
  if (!unit) return false
  return currentMs >= unit.endMs
}

/** 「继续」要跟读的下一个单元；已经是最后一句时返回 -1 */
export function nextUnitIndex(units: ShadowUnit[], index: number): number {
  const next = index + 1
  return next >= 0 && next < units.length ? next : -1
}

/**
 * 播放位置从 `fromMs` 走到 `toMs` 这段里，**播完**了哪几句（v2-M2 §4B.3）。
 *
 * 「边听边揭」在普通播放下靠它判断该揭开谁：跟读模式关着时没有 `shadowIndex`
 * 可用（恒为 -1），只能看播放头越过了哪些句末。
 *
 * 左开右闭 `(fromMs, toMs]`：`endMs` 恰好等于 `toMs` 算播完了，
 * 等于 `fromMs` 的上一跳已经算过，不能再算一次。
 *
 * ⚠️ **调用方必须先确认这一段是"连续播过去的"**。拖进度条跳过的区间同样满足
 * 这个区间条件，但那些句子用户根本没听过——§4B.3 要求"往后跳过的仍然遮着"。
 * 连续性由播放器那边的 `lastTickMs` 负责（见 store/player.ts），不在这里判，
 * 因为这个函数看不到"中间发生过一次跳转"。
 *
 * `toMs` 允许传 `Infinity`：视频播到底时，最后一句的 `endMs` 可能**不小于**视频总长，
 * 永远等不到"播放位置超过它"的那一跳（真实字幕里很常见）。那时右边界放开，
 * 把剩下的都算播完。
 */
export function unitsEndedBetween(units: ShadowUnit[], fromMs: number, toMs: number): number[] {
  if (!(toMs > fromMs)) return []
  const out: number[] = []
  for (let i = 0; i < units.length; i++) {
    const end = units[i].endMs
    if (end > fromMs && end <= toMs) out.push(i)
  }
  return out
}

/**
 * 非语音标记：`[Music]` `(Applause)` `♪…♪` `>>`。
 * 和断句前那道剔除（segmenter.ts 的 stripNonSpeech）是同一类东西，
 * 这里做的是**兜底**，形状比那边宽松：只要整句除掉标记后没剩下字母数字，就算没有话。
 */
const NON_SPEECH = /[[(][^\])]*[\])]|♪[^♪]*♪|♪+|>>/g

/**
 * 这一句里有没有**能跟读的话**（BACKLOG #14 的那条设计原则）。
 *
 * 正常路径上单元里不该有非语音标记——它们在分词前就被剔掉了（v1 TDD §2.2a），
 * 所以这个判断平时恒为 true。留着它是因为"非语音段不等用户开口"是原则，
 * 而原则要有个地方落到代码上：老库里旧算法切的单元、将来新加的字幕来源，
 * 都可能送进来一个只有 `[Music]` 的单元。那时候自动跟读会停在那儿
 * **等一个永远不会来的跟读**，而界面上只表现为"播放器莫名其妙不动了"。
 */
export function isSpeechUnit(unit: ShadowUnit | undefined): boolean {
  if (!unit) return false
  return /[\p{L}\p{N}]/u.test(unit.text.replace(NON_SPEECH, ''))
}

/**
 * 换人开头的附和短到这个程度就**不停**（R0，v2-M1 §3.5）。
 *
 * `>> Yeah.` `>> All right.` 这种，停下来让人跟读两个词、再按一次空格，
 * 打断感比练到的东西大。实测 `NQSjGEYAbJE`：658 个单元里 ≤2 词的有 82 个，
 * 其中 37 个是换人开头的——占全部单元 5.6%。
 *
 * **常量，不做设置项**（理由同 BACKLOG #18：这类参数实测很少有人去调）。
 */
export const BACKCHANNEL_MAX_WORDS = 2

/**
 * 播到这个单元末尾时，要不要停下来等跟读。
 *
 * 手动跟读和自动跟读**共用这一个判断**——两边各写一套的话，迟早变成
 * "手动会停、自动不停"，而那种不一致用户只会觉得"这应用时灵时不灵"。
 *
 * 三条规则，按优先级：
 *
 * 1. **用户主动选中的那一句，一定停。** 他点了这句话，就是想练它，
 *    哪怕它只有两个词。自动推进和主动选择是两回事。
 * 2. 非语音单元不停（BACKLOG 第 17 条）。
 *    ⚠️ v1 里这条**只在自动跟读那条路上实现了**，手动跟读其实还会停在
 *    `[Music]` 这种单元上。M1 起两条路一致。
 * 3. 换人开头且 ≤2 词的附和不停（见上）。
 *    同一说话人的短句**照常停**——"Wow." "Let's go." 这些值得跟读，
 *    和被人打断时的"嗯""好的"不是一回事。
 */
export function shouldPauseForUnit(unit: ShadowUnit | undefined, userChosen = false): boolean {
  if (!unit) return false
  if (userChosen) return true
  if (!isSpeechUnit(unit)) return false

  const words = unit.text.trim().split(/\s+/).filter(Boolean).length
  return !(unit.speakerChange === true && words <= BACKCHANNEL_MAX_WORDS)
}

/**
 * 打开跟读模式时，从当前播放位置决定该跟读哪一句。
 *
 * 位置还在第一句之前（片头音乐等）时落到第 0 句——否则 index 为 -1，
 * 边界判断永远不成立，开了跟读模式却毫无反应。
 */
export function initialShadowIndex(units: ShadowUnit[], currentMs: number): number {
  if (units.length === 0) return -1
  const active = findActiveUnitIndex(units, currentMs)
  return active < 0 ? 0 : active
}
