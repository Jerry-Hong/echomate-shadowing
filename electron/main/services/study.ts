import { isStudyDay } from '@shared/study-day'
import { DEFAULT_STUDY_GOAL_MS, STUDY_GOAL_MAX_MS } from '@shared/study-config'
import type {
  StudyClearResponse,
  StudyDayEntry,
  StudyHistory,
  StudyResponse,
  StudyToday,
  StudyTotal,
} from '@shared/types'
import type { Db } from './db'
import { readStudyGoalMs, writeStudyGoalMs } from './settings'

/**
 * `study_days` 表的读写（v2-M3 §5.4）。纯 SQL 层，用临时库就能测。
 *
 * "今天是哪天"不在这一层决定——调用方把日期传进来。这样这一层完全不认识
 * 时区和时钟，而跨 0 点那套逻辑只有 shared/study-day.ts 一个出处。
 */

/**
 * 一条增量合法吗。
 *
 * 入参来自渲染进程，一律当不可信（和 videos:remove 那条同一个态度）。
 * 挡掉的三种：
 *   · 日期不是一天（`'2026-13-45'` 形状对、不是任何一天）；
 *   · 毫秒不是正有限数（0 和负数都不该出现，负数更是把记录往回扣）；
 *   · 单条超过一整天——一次增量最多就是一天，比这还大只能是算错了。
 */
function isValidEntry(raw: unknown): raw is StudyDayEntry {
  if (typeof raw !== 'object' || raw === null) return false
  const { day, ms } = raw as { day?: unknown; ms?: unknown }
  if (!isStudyDay(day)) return false
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return false
  return ms <= STUDY_GOAL_MAX_MS
}

/**
 * 把这些增量**累加**进对应的那几天。返回真正写进去的条数。
 *
 * ⚠️ `ms = ms + excluded.ms` —— **是加不是覆盖**。写成覆盖的话，
 * 每 30 秒一次的增量会把一天的累计一直压在 30 秒左右，而且一声不响。
 *
 * 一次调用一个事务：跨 0 点那一跳带着两天进来，要么两天都记上，
 * 要么一天都不记——只记上一半的话，前一天永远停在差几秒的地方，
 * 而那一天之后再也不会被写到（界面上它已经不是"今天"了）。
 *
 * **非法的那几条跳过、合法的照常写**，不是整批拒绝：时间是累加出来的，
 * 为了一条坏数据把用户真学的那几分钟一起丢掉，代价明显更大。
 */
export function addStudyMs(
  db: Db,
  entries: readonly unknown[],
  now: number,
): number {
  const valid: StudyDayEntry[] = []
  for (const raw of entries) {
    if (isValidEntry(raw)) {
      valid.push(raw)
      continue
    }
    /**
     * 跳过的那一条要**说出来**，不能静默吞掉。
     *
     * 这里收到坏数据只有两种可能：渲染层的累加算错了，或者有人手搓 IPC。
     * 前者是真 bug，而它在界面上只表现为"今天少记了一点时间"——
     * 一个用户永远不会报告、我们也永远查不出的症状。日志里有这一行，
     * 至少能在下次看日志时知道该从哪儿查。
     */
    console.warn('[study] 跳过一条非法的学习时长增量：', JSON.stringify(raw))
  }
  if (valid.length === 0) return 0

  const upsert = db.prepare(
    `INSERT INTO study_days (day, ms, updated_at)
     VALUES (@day, @ms, @now)
     ON CONFLICT(day) DO UPDATE SET
       ms = ms + excluded.ms,
       updated_at = excluded.updated_at`,
  )

  const tx = db.transaction((rows: StudyDayEntry[]): number => {
    for (const row of rows) upsert.run({ day: row.day, ms: Math.floor(row.ms), now })
    return rows.length
  })

  return tx(valid)
}

/** 某一天学了多少毫秒；没有这一行就是 0（而不是 null） */
export function readStudyMs(db: Db, day: string): number {
  if (!isStudyDay(day)) return 0
  const row = db.prepare('SELECT ms FROM study_days WHERE day = ?').get(day) as
    | { ms: number }
    | undefined
  return row?.ms ?? 0
}

// ---------------------------------------------------------------------------
// 三条通道的本体（§5.4）
// ---------------------------------------------------------------------------
//
// 放在 service 层而不是 ipc 层，和 review-service.ts 的 gradeEntry 一样：
// `db` 可能是 null 这件事的处理方式是**业务决定**，而不是接线细节，
// 所以它得能在 node 里直接测——ipc/study.ts 那一层要 electron 才跑得起来，
// 而"库没起来时到底回什么"恰恰是最该被钉住的一条。

const DB_ERROR = {
  code: 'UNKNOWN' as const,
  message: '数据库尚未初始化，这一次没有写进去',
}

/** 现在是哪天、今天多少、目标多少 */
export function studySnapshot(db: Db, day: string): StudyToday {
  return { day, ms: readStudyMs(db, day), goalMs: readStudyGoalMs(db) }
}

/**
 * 读：库没起来就给一个零快照。
 *
 * 这条路上**没有东西会被丢掉**——渲染层只是显示 0:00，
 * 它自己手里的 pending 一个字不动。和 `videos:list` 在库没起来时
 * 给空列表同一个理由：计时器宁可显示 0:00，也不该让 tab 栏白着。
 */
export function studyToday(db: Db | null, day: string): StudyToday {
  if (!db) return { day, ms: 0, goalMs: DEFAULT_STUDY_GOAL_MS }
  return studySnapshot(db, day)
}

/**
 * 写增量。**库没起来时必须报失败，不能回零快照冒充成功。**
 *
 * 渲染层把回执当作今天的权威值，并据此清掉本地还没写出去的增量
 * （study-timer.ts 的 `synced`）。回一个 `ms: 0` 的假快照，表现出来是
 * 计时器当场跳回 0:00，而用户刚学的那半小时已经被丢掉了——
 * 没有报错、没有日志、下次打开也找不回来。
 * 报失败的话渲染层走 `flush-failed`，增量留在 pending 里下次重写。
 */
export function studyAdd(db: Db | null, entries: unknown, now: number, day: string): StudyResponse {
  if (!db) return { ok: false, error: DB_ERROR }

  // 渲染进程传过来的东西一律当不可信：IPC 入参不是函数调用。
  // 收到一个非数组就在主进程里抛，在渲染侧变成一个没人接的 rejected
  // promise——表现出来是"计时器的数字再也不涨了"，而且没有任何线索。
  if (!Array.isArray(entries)) {
    console.warn('[study] study:add 收到的不是数组，这一次没写：', JSON.stringify(entries))
    return { ok: true, today: studySnapshot(db, day) }
  }

  addStudyMs(db, entries, now)
  return { ok: true, today: studySnapshot(db, day) }
}

/**
 * 设今日目标。返回完整快照——弹层里改完目标，"已学 / 目标"两个数要一起刷新。
 *
 * 库没起来时同样报失败：回一个 `goalMs: 0` 的假快照，用户会看到自己刚选的
 * 30 分钟当场弹回"不设目标"，却没有任何提示说没存上。
 *
 * ⚠️ 这一点和 `review:setConfig` 不同——那条在库没起来时回了默认配置。
 * 那是 M7 的旧写法，代价是"设置没保存上但界面显示保存了"；
 * 这里丢的是累加出来的时间和用户刚做的选择，不能照抄。
 */
export function studySetGoal(db: Db | null, goalMs: unknown, day: string): StudyResponse {
  if (!db) return { ok: false, error: DB_ERROR }

  writeStudyGoalMs(db, goalMs)
  return { ok: true, today: studySnapshot(db, day) }
}

// ---------------------------------------------------------------------------
// 打卡面板的三条通道（v2.1-M6 §9.2 / §9.3）
// ---------------------------------------------------------------------------
//
// 只**加**，上面已有的函数一个字没改。日期照旧由调用方传进来：
// "最近 30 天是哪 30 天"在 ipc/study.ts 用 `recentDayKeys(Date.now(), n)` 算，
// 这一层只认现成的日期字符串。

/**
 * 这几天各学了多少，**和 `keys` 等长、同序**，没有记录的那天补 0。
 *
 * `keys` 是连续的、从早到晚的本地日期（recentDayKeys 的产物），所以一条
 * `BETWEEN 首 AND 尾` 就够了——`YYYY-MM-DD` 的字典序就是日期序。
 *
 * 库里比"今天"还晚的行（系统时钟被往回调过，§9.0 决定 10）落在窗口外，
 * 不显示；它们照样进 total、照样被清零。只写注释，不专门处理。
 */
export function readStudyHistory(db: Db, keys: readonly string[]): StudyDayEntry[] {
  if (keys.length === 0) return []
  const rows = db
    .prepare('SELECT day, ms FROM study_days WHERE day BETWEEN ? AND ?')
    .all(keys[0], keys[keys.length - 1]) as StudyDayEntry[]
  const byDay = new Map(rows.map((r) => [r.day, r.ms]))
  return keys.map((day) => ({ day, ms: byDay.get(day) ?? 0 }))
}

/**
 * 从开始到现在一共学了几天、多少毫秒。
 *
 * `days` **只数 `ms > 0`**（决定 E）：库里可能有 `ms = 0` 的行
 * （`isValidEntry` 只要求 `ms > 0`，写入时 `Math.floor`，传 0.5 会落成 0），
 * 那一天不算打过卡。`ms` 是全表之和，含未来日期（决定 10）。
 */
export function readStudyTotal(db: Db): StudyTotal {
  const row = db
    .prepare(
      'SELECT COALESCE(SUM(CASE WHEN ms > 0 THEN 1 ELSE 0 END), 0) AS days, COALESCE(SUM(ms), 0) AS ms FROM study_days',
    )
    .get() as StudyTotal
  return { days: row.days, ms: row.ms }
}

/**
 * 清零全部学习记录（§9.3）。**只删 `study_days` 的行，settings 一行不碰**——
 * 今日目标 `study.timer.goalMs` 就在 settings 里，它必须留下（§11）。
 *
 * 一个事务里先统计再删：返回的 `removed` 是**这一次真正删掉的**，
 * 界面拿它说「已清除 X 天、共 Y」。分成两步读写的话，中间插进来一条
 * `study:add`，报出去的数就和实际删掉的对不上。
 */
export function clearAllStudy(db: Db): StudyTotal {
  const tx = db.transaction((): StudyTotal => {
    const removed = readStudyTotal(db)
    db.prepare('DELETE FROM study_days').run()
    return removed
  })
  return tx()
}

/** 读：库没起来就给一串 0（同 `studyToday` 给零快照的理由） */
export function studyHistory(db: Db | null, keys: readonly string[]): StudyHistory {
  const days = db ? readStudyHistory(db, keys) : keys.map((day) => ({ day, ms: 0 }))
  return { today: keys[keys.length - 1] ?? '', days }
}

/** 读：库没起来就是 0 天 0 毫秒 */
export function studyTotal(db: Db | null): StudyTotal {
  return db ? readStudyTotal(db) : { days: 0, ms: 0 }
}

/**
 * 写：库没起来**必须报失败**（同 `studyAdd`）。回一个"清掉了 0 天"的成功，
 * 界面会说"已清除"，而用户的记录其实一行没动——下次打开面板它们又全回来了。
 */
export function studyClear(db: Db | null): StudyClearResponse {
  if (!db) {
    return {
      ok: false,
      error: { code: 'UNKNOWN', message: '数据库尚未初始化，这一次没有清除' },
    }
  }
  return { ok: true, removed: clearAllStudy(db) }
}
