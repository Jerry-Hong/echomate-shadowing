import type { StudyDayEntry } from './types'

/**
 * 学习时长的"哪一天"（v2-M3 §5.2 跨 0 点）。
 *
 * 主进程（`study:today` 要回答"今天"是哪天）和渲染进程（累加时要把增量分到
 * 哪一天）共用这一份，理由同 shadow-config / mask-config：两边各写一套的话，
 * 界面上显示的"今天"和库里那一行的 key 会在某个时刻对不上，
 * 而那只会表现为"今天的时间怎么没了"。
 */

/**
 * 本地日期，`YYYY-MM-DD`。
 *
 * 刻意用**本地**年月日逐段拼，不用 `toISOString().slice(0, 10)`——后者是 UTC，
 * 在东八区会让晚上八点开始学的那段记到"明天"。
 * `shared/youtube.ts` 的 `formatDate` 为同一个坑写过注释，这两个函数
 * 对同一时刻必须给出同一天（有单测钉住）。
 *
 * ⚠️ 非有限输入会得到 `NaN-NaN-NaN`，**刻意不兜底成某一天**：
 * 编一个 `1970-01-01` 出来会把脏数据安静地写进库，而 `isStudyDay` 认不出
 * 这个形状，坏值会在 IPC 的入口被当场挡掉（见 electron/main/ipc/study.ts）。
 */
export function localDayKey(wallMs: number): string {
  const d = new Date(wallMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 这一刻所在那个本地日期的 00:00:00.000 */
export function startOfLocalDay(wallMs: number): number {
  return new Date(wallMs).setHours(0, 0, 0, 0)
}

/**
 * 下一个本地午夜。
 *
 * 用 `new Date(y, m, d + 1)` 而不是 `startOfLocalDay + 24h`：
 * 夏令时那两天是 23 / 25 小时，加 24 小时会落在午夜前后一小时的地方，
 * 于是跨天拆分会把一小时记到错误的一天。`d + 1` 交给 Date 自己处理，
 * 月末和夏令时都对。
 */
function nextLocalMidnight(wallMs: number): number {
  const d = new Date(wallMs)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
}

/**
 * 含今天在内的最近 `n` 个本地日期，**从早到晚**，最后一个是今天（v2.1-M6 §9.2）。
 *
 * 往前推用 `new Date(y, m, d - i)`，**不用** `wallMs - i * 24h`：
 * 夏令时那两天是 23 / 25 小时，减 24 小时会在春季跳过一天、在秋季把同一天数两次
 * （tests/unit/study-day-dst.test.ts 两个方向各钉一条）。`d - i` 交给 Date 自己处理，
 * 跨月、跨年、闰年和夏令时都对。
 *
 * 日期一律走 `localDayKey`——和库里那一行的 key 同一个出处，
 * 打卡日历上的"今天"和计时器写进去的"今天"不会漂开。
 *
 * `n` 由调用方保证是正整数（IPC 那一层钳在 1~366）；不是的话给空数组。
 */
export function recentDayKeys(wallMs: number, n: number): string[] {
  if (!Number.isInteger(n) || n <= 0) return []
  const d = new Date(wallMs)
  const keys: string[] = []
  for (let i = n - 1; i >= 0; i--) {
    keys.push(localDayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - i).getTime()))
  }
  return keys
}

/**
 * 是不是一个合法的日期 key。IPC 入参要过这一道（§5.5：错误日期格式被拒）。
 *
 * 连月日范围一起查，不只看形状：`'2026-13-45'` 符合 `\d{4}-\d{2}-\d{2}`
 * 但它不是任何一天，让它进库等于在表里留一行永远不会被读到的垃圾。
 */
export function isStudyDay(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return false
  const month = Number(m[2])
  const day = Number(m[3])
  return month >= 1 && month <= 12 && day >= 1 && day <= 31
}

/**
 * 把一段时长按**本地日期**拆开（§5.2 跨 0 点）。
 *
 * @param fromWallMs 这一段的起点（墙钟）
 * @param toWallMs   这一段的终点（墙钟）
 * @param deltaMs    这一段**实际走过**的毫秒数——来自单调时钟，不是
 *                   `toWallMs - fromWallMs`。两者在正常情况下几乎相等，
 *                   但睡眠 / 对时的时候差得很远，而要记的是前者（§5.2）。
 *
 * 分法：按墙钟区间落在各天的**比例**切 `deltaMs`，最后一天拿余数，
 * 所以各桶之和**严格等于** `deltaMs`，一毫秒都不会凭空多出或消失。
 *
 * 实践中一跳最多跨一个午夜（单跳上限 5 分钟，见 study-timer.ts），
 * 但这里按区间的定义写成循环——多一个午夜不需要多一条代码路径。
 */
export function splitAcrossLocalDays(
  fromWallMs: number,
  toWallMs: number,
  deltaMs: number,
): StudyDayEntry[] {
  if (!Number.isFinite(fromWallMs) || !Number.isFinite(toWallMs)) return []
  if (!Number.isFinite(deltaMs)) return []

  const ms = Math.floor(deltaMs)
  if (ms <= 0) return []

  /**
   * 墙钟没往前走（系统对时、改时区、甚至改了系统时间）：整段记到**落点**那一天。
   * 按比例切会得到负数桶，而负数桶进了库就是把那一天的记录往回扣。
   */
  if (toWallMs <= fromWallMs) return [{ day: localDayKey(toWallMs), ms }]

  const span = toWallMs - fromWallMs
  const segments: Array<{ day: string; wall: number }> = []
  let cursor = fromWallMs
  while (cursor < toWallMs) {
    const edge = Math.min(nextLocalMidnight(cursor), toWallMs)
    /**
     * 下一个午夜必然**晚于** cursor（`new Date(y, m, d + 1)` 保证）。
     * 真要是不晚，这里绝不能原地打转——渲染层每秒调一次这个函数，
     * 一个死循环会把整个界面冻住，而且看起来像"应用卡死"而不像时间算错。
     * 兜不住的那一段整体记到当天，和不加这道保险时的结果一样准。
     */
    if (edge <= cursor) {
      segments.push({ day: localDayKey(cursor), wall: toWallMs - cursor })
      break
    }
    segments.push({ day: localDayKey(cursor), wall: edge - cursor })
    cursor = edge
  }

  const out: StudyDayEntry[] = []
  let used = 0
  segments.forEach((seg, i) => {
    // 前面几段一律向下取整、最后一段拿余数：这样余数必然 ≥ 0，
    // 四舍五入会让前几段加起来超过 ms，最后一段变成负数
    const part = i === segments.length - 1 ? ms - used : Math.floor((ms * seg.wall) / span)
    used += part
    if (part > 0) out.push({ day: seg.day, ms: part })
  })

  return out
}
