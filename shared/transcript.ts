import type { ShadowUnit } from './types'

/**
 * 找出某个播放位置落在哪个跟读单元上。高亮和（M5 的）跟读状态机都用它。
 *
 * 用二分而不是遍历：播放时约每 200ms 调一次，长视频有上千个单元。
 * 单元之间可能有空隙（没人说话），落在空隙里时归给**上一句**——
 * 播放刚过一句末尾、下一句还没开始时，高亮停在刚读完的那句上，
 * 比闪回"无高亮"稳定得多。
 *
 * @returns 命中的下标；ms 早于第一句时返回 -1
 */
export function findActiveUnitIndex(units: ShadowUnit[], ms: number): number {
  if (units.length === 0) return -1
  if (ms < units[0].startMs) return -1

  let lo = 0
  let hi = units.length - 1
  let ans = -1

  // 找最后一个 startMs <= ms 的单元
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (units[mid].startMs <= ms) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  return ans
}

/**
 * 找出哪一句里出现了这段文字。生词本的「跳回原句」用它。
 *
 * **不拿保存时的 context 逐字比对。** 那句话是收藏**当时**的断句结果，
 * 而字幕可能已经重新补过标点、重新断过句了——逐字比对基本必然落空，
 * 表现就是"点了跳转，视频跳到开头"。所以按词条本身找，
 * 并且大小写、标点一律不算数（收藏时框进来的那个句号不该让它找不到）。
 *
 * @returns 命中的下标；找不到返回 -1（由调用方决定怎么办，别默默跳第一句）
 */
export function findUnitByText(units: ShadowUnit[], needle: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()

  const target = norm(needle)
  if (!target) return -1

  return units.findIndex((u) => norm(u.text).includes(target))
}
