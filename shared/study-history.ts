/**
 * 打卡面板的纯逻辑（v2.1-M6，TDD §9.0 决定 A / C / 8）。
 *
 * 只做"一个毫秒数怎么分档、怎么写成字"，不认识日期、不认识时钟——
 * 日期在 shared/study-day.ts，"今天"在主进程的 IPC 层算。
 * 放在 shared/：确认框（渲染进程）和单测都要用同一份，两边各写一套的话
 * 格子里写的「41分」和总累计写的「41 分钟」会在某个边界上对不上。
 *
 * 负数 / NaN / Infinity 一律按 0 算（2026-12-02 Xixi 定）：库里的 ms 来自累加，
 * 正常不会出现这些值；真出现了，当成"没有记录"比画出一个奇怪的档位安全。
 */

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** 五档的分界（分钟），左闭右开。0 档**只表示 ms = 0**，不是"不到某个数" */
export const STUDY_TIER_MINUTES = [15, 30, 60] as const

export type StudyTier = 0 | 1 | 2 | 3 | 4

function clean(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

/**
 * 颜色档位（决定 A）：
 * 0 = 没有记录；1 = 0 < 分钟 < 15；2 = 15 ≤ 分钟 < 30；3 = 30 ≤ 分钟 < 60；4 = ≥ 60。
 *
 * 直接拿毫秒和分界比，不先取整到分钟：14:59.999 是 1 档、15:00 是 2 档，
 * 先 `Math.floor` 成分钟再比也一样，但先 `Math.round` 的话 14:30 就跑到 2 档去了。
 */
export function studyTier(ms: number): StudyTier {
  const v = clean(ms)
  if (v === 0) return 0
  const [t1, t2, t3] = STUDY_TIER_MINUTES
  if (v < t1 * MINUTE_MS) return 1
  if (v < t2 * MINUTE_MS) return 2
  if (v < t3 * MINUTE_MS) return 3
  return 4
}

/**
 * 总累计、确认框里的时长（决定 C）。分钟**一律向下取整**——宁可少说，不说多：
 *   · 0 →「0 分钟」
 *   · 0 < ms < 1 分钟 →「不到 1 分钟」（向下取整会得到「0 分钟」，那等于说没学）
 *   · < 1 小时 →「25 分钟」
 *   · ≥ 1 小时 →「4 小时 10 分钟」，整点「4 小时」
 */
export function formatStudyDuration(ms: number): string {
  const v = clean(ms)
  if (v === 0) return '0 分钟'
  const minutes = Math.floor(v / MINUTE_MS)
  if (minutes === 0) return '不到 1 分钟'
  if (v < HOUR_MS) return `${minutes} 分钟`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分钟`
}

/**
 * 日历格子里的短写法（决定 8，格子约 48px 宽）。口径和 `formatStudyDuration` 一致，只是更短：
 *   · 0 → 空串（没有记录的格子**不写时长**，§9.2）
 *   · 不到 1 分钟 →「<1分」
 *   · < 1 小时 →「25分」
 *   · ≥ 1 小时 →「1时5分」，整点「2时」
 */
export function formatCellDuration(ms: number): string {
  const v = clean(ms)
  if (v === 0) return ''
  const minutes = Math.floor(v / MINUTE_MS)
  if (minutes === 0) return '<1分'
  if (v < HOUR_MS) return `${minutes}分`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m === 0 ? `${h}时` : `${h}时${m}分`
}

/* ───────── 日历格子用的日期（v2.1-M6-2）───────── */

/**
 * 拆 `YYYY-MM-DD`。格式不对返回 null——调用方拿到的日期都来自主进程的 `recentDayKeys`，
 * 正常不会坏；坏了宁可这一格不写日期，也不要画出一个 NaN/NaN。
 */
function parseDayKey(day: string): { y: number; m: number; d: number } | null {
  const hit = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!hit) return null
  return { y: Number(hit[1]), m: Number(hit[2]), d: Number(hit[3]) }
}

/**
 * 星期几，**周一 = 0 … 周日 = 6**（日历按周一在前排，§9.2）。
 *
 * 只用日期字符串里的年月日构造一个本地日期再取 `getDay()`：这是**纯日历运算**，不读时钟、
 * 不关心"今天是哪天"，所以不违背 §9.2"渲染进程不做日期运算"的本意（那条防的是两边对"今天"理解漂开）。
 * 构造本地午夜在某些时区当天可能不存在（午夜切夏令时），`Date` 会顺延到当天 01:00，**仍是同一天**，星期不变。
 * 格式不对返回 0（排在周一那一列，不至于把整张表排乱）。
 */
export function weekdayMon0(day: string): number {
  const p = parseDayKey(day)
  if (!p) return 0
  return (new Date(p.y, p.m - 1, p.d).getDay() + 6) % 7
}

/** 格子里的日期（决定 8）：每月 1 号写「12/1」，其余只写日「28」 */
export function cellDateLabel(day: string): string {
  const p = parseDayKey(day)
  if (!p) return ''
  return p.d === 1 ? `${p.m}/1` : String(p.d)
}

/**
 * 格子的 `aria-label`（§9.2）：「11月28日 学习 41 分钟」/「11月30日 没有学习记录」。
 * 时长和总累计同一个函数（决定 C）——读屏念出来的和确认框写的是同一个口径。
 */
export function cellAriaLabel(day: string, ms: number): string {
  const p = parseDayKey(day)
  const date = p ? `${p.m}月${p.d}日` : day
  return studyTier(ms) === 0 ? `${date} 没有学习记录` : `${date} 学习 ${formatStudyDuration(ms)}`
}
