import type { RecordingEntry, ShadowUnit } from './types'

/**
 * 一条录音还算不算数（v2-M4 §6.4 最后一条）。
 *
 * ## 问题
 *
 * 录音是按**句子编号**存的（`recordings` 的主键是 videoId + unit_index），
 * 而句子编号会变：
 *   · 断句规则升版（M1 的 R0 把 593 个单元里的 47 个重切了）；
 *   · 用户点「重新补标点」，文本变了、断句跟着全变；
 *   · 断句参数（pauseMs）调过。
 * 编号一错位，第 12 条录音就会被当成"第 12 句的录音"播给用户听——
 * 而那已经是别人的句子了。**张冠李戴比没有录音糟得多**：
 * 用户会以为自己读错了，或者以为录音功能坏了。
 *
 * ## 判据：录的时候那一句的**文本和起点**，必须和现在这一句一模一样
 *
 * 落库时存了 `text` / `startMs` / `endMs` / `segSig` 四样，这里只用前两样：
 *   · 文本一致 + 起点一致 → 就是同一句，有效；
 *   · 任何一样不一致，或者这个编号现在根本不存在 → 失效。
 *
 * ⚠️ **刻意不拿 `segSig` 当快路**（第一版想这么做，是错的）。指纹是
 * `规则版本:pauseMs`，它**不包含标点状态**——用户点一次「重新补标点」，
 * 文本全变而指纹纹丝不动。拿它当"有效"的证据会让错位的录音被放行，
 * 而这正是这个函数要防的事。指纹留在库里只当排查线索。
 *
 * ⚠️ 反过来也成立：规则升版（v6 → v7）但**这一句恰好没变**时，
 * 文本和起点都一致 → 仍然有效。不该因为版本号变了就把好录音一律作废。
 */
export function isRecordingValid(
  entry: RecordingEntry,
  units: readonly ShadowUnit[],
): boolean {
  const unit = units[entry.unitIndex]
  if (!unit) return false
  return unit.text === entry.text && unit.startMs === entry.startMs
}

/**
 * 第 index 句有没有**还算数**的录音。
 *
 * 界面上两处都问这个问题（全文里的麦克风图标、跟读栏的三个按钮），
 * 所以答案只写一次：两处各判一套的话，迟早变成"图标显示有录音、
 * 按钮却不出现"，而用户完全看不出为什么。
 */
export function hasValidRecording(
  entries: ReadonlyMap<number, RecordingEntry>,
  index: number,
  units: readonly ShadowUnit[],
): boolean {
  const entry = entries.get(index)
  return entry !== undefined && isRecordingValid(entry, units)
}
