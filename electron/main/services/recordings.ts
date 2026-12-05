import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  formatBytes,
  isRecordFull,
  RECORD_MAX_BYTES_OPTIONS,
  RECORD_MAX_BYTES_LABEL,
} from '@shared/record-config'
import type {
  AppError,
  RecordingEntry,
  RecordingInput,
  RecordingSaveResponse,
  RecordingUsage,
} from '@shared/types'
import type { Db } from './db'

/**
 * 跟读录音的落盘与索引（v2-M4 §6.4）。
 *
 * ## 分工
 *
 * · **编码不在这里**。音频是 Float32，拼接与 WAV 编码在 `shared/wav.ts`
 *   （渲染进程调用，纯函数、node 里可测）。这一层只管"把这串字节存成这个文件、
 *   记一行索引、算占用"——它**完全不认识采样率和 Float32**。
 * · 判"这条录音还算不算数"也不在这里（§6.4 最后一条）：那要拿当前的
 *   `units` 比对，而 units 只有渲染进程有。这里只负责**原样存回**录的时候
 *   那一句是什么样（start/end/text/segSig）。
 *
 * ## 为什么整个模块都收字符串 videoId
 *
 * 和 `punctuation` 表同一个理由（db.ts 的注释）：重抓字幕会把 videos/cues
 * 整体覆盖重写，删掉再加回来还会换一个新的 `videos.id`。录音挂在那个自增 id 上
 * 会被这些和录音无关的操作带走。代价是删视频要显式删录音（§4A.2，第 7 步）。
 */

/** 录音根目录名。放在 userData 下，和 shadow.db 平级 */
export const RECORDINGS_DIR = 'recordings'

/**
 * YouTube 视频 id 的字符集。**进路径之前必须过这一道。**
 *
 * 渲染进程传来的东西一律当不可信（和 `videos:remove` 那条注释同一个立场）：
 * 一个 `../../..` 就能把 WAV 写到应用数据目录外面去，而这条路上没有任何
 * 其它检查——`join()` 会老老实实地把它拼出来。
 */
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{5,20}$/

/**
 * "这一次跟读里，哪一句已经被放行过"（§6.7 的"越线那一句让它录完"）。
 *
 * ## 为什么需要它
 *
 * 一句跟读会分好几段到达（§6.2），每段都把**整条**录音重编一遍发来。
 * 单看"已用 ≥ 上限"的话，正好越线的那一句会在第二段上被拒——
 * 于是盘上留下的是**半句**，而界面上它是一条有录音、点开能播的句子，
 * 听起来就是自己读了一半。所以"这一句的这次跟读"要有一个放行记号。
 *
 * ## 为什么不存库、也不是别的什么状态
 *
 * 它说的是**本次运行里**的事，重启就该没有（§6.7：启动时已超出就直接
 * 进入停止保存）。存起来的话，"重开一下又能多录一句"，上限形同虚设。
 * 真正的"停不停"仍然只由 `isRecordFull(占用, 上限)` 算出来——
 * 这个记号只决定"越线那一下算不算同一句"。
 *
 * 显式传进来而不是放模块级变量：模块级的话测试之间会互相串，
 * 而"上一条用例越线的那一句在下一条里还被放行"这种串台不会报错。
 */
export interface RecordPass {
  /** `videoId:unitIndex`。null = 这一次跟读还没有被放行过的句子 */
  unit: string | null
}

export const newRecordPass = (): RecordPass => ({ unit: null })

/**
 * 测试开关 `SHADOW_RECORD_MAX_BYTES`：把用户选的档位换成测试量级的字节数。
 * **只有主进程读它**（渲染进程照旧显示真实档位，它要显示的就是用户选的那个）。
 *
 * 没有这道缝的话，验"到顶之后拒"要真的写满 100MB——一条用例几十秒、
 * 还要在磁盘上来回折腾，于是这条路实际上就不会被自动验。
 *
 * 两种写法：
 *   · 单个数字 `4096`              —— 所有限额档位一律当 4096 字节；
 *   · 逗号表 `4096,20480,40960,0` —— 按 `RECORD_MAX_BYTES_OPTIONS` 的顺序替换，
 *     于是"在设置页点一下小档位就满了"在 e2e 里也验得到（§6.7 的"改小上限立即生效"）。
 *
 * ⚠️ **「不限」永不被替换**。那是这个开关唯一不能碰的一档：碰了的话，
 * 验「不限」的那条用例验的其实是"一个很小的上限"，而真实的「不限」
 * （§6.7：永不提示、永不停止）永远没人验。
 *
 * 脏值一律原样返回用户的档位——测试缝写错了该表现成"开关没生效"，
 * 不该顺手把上限变成 0（不限）或者 1（什么都存不下）。
 */
export function effectiveMaxBytes(gear: number, raw: string | undefined): number {
  if (gear === 0) return 0
  const text = (raw ?? '').trim()
  if (text === '') return gear

  const parts = text.split(',')
  if (parts.length > 1) {
    const at = RECORD_MAX_BYTES_OPTIONS.indexOf(gear as (typeof RECORD_MAX_BYTES_OPTIONS)[number])
    const picked = at >= 0 ? Number(parts[at]?.trim()) : NaN
    return Number.isFinite(picked) && picked >= 0 ? picked : gear
  }

  const n = Number(text)
  return Number.isFinite(n) && n >= 0 ? n : gear
}

interface RecordingRow {
  unit_index: number
  file: string
  bytes: number
  duration_ms: number
  start_ms: number
  end_ms: number
  text: string
  seg_sig: string | null
  created_at: number
}

function error(code: AppError['code'], message: string): AppError {
  return { code, message }
}

function toRow(r: RecordingRow): RecordingEntry {
  return {
    unitIndex: r.unit_index,
    bytes: r.bytes,
    durationMs: r.duration_ms,
    startMs: r.start_ms,
    endMs: r.end_ms,
    text: r.text,
    segSig: r.seg_sig,
    createdAt: r.created_at,
  }
}

/** 占用 = 索引里所有录音的字节之和（§6.7 的判定依据） */
export function recordingUsage(db: Db | null, maxBytes: number): RecordingUsage {
  if (!db) return { bytes: 0, count: 0, maxBytes }
  const row = db
    .prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS count FROM recordings')
    .get() as { bytes: number; count: number }
  return { bytes: row.bytes, count: row.count, maxBytes }
}

/** 这个视频有录音的句子（不含音频字节，§6.4） */
export function listRecordings(db: Db | null, videoId: unknown): RecordingEntry[] {
  if (!db || typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) return []
  const rows = db
    .prepare(
      `SELECT unit_index, file, bytes, duration_ms, start_ms, end_ms, text, seg_sig, created_at
         FROM recordings WHERE video_id = ? ORDER BY unit_index`,
    )
    .all(videoId) as RecordingRow[]
  return rows.map(toRow)
}

/**
 * 取一句录音的字节。没有就给 null。
 *
 * **索引在、文件不在时也给 null**（而不是抛）：那是一条孤儿行，
 * 调用方该表现成"这句没有录音"，而不是让回听按钮点下去报错。
 * 孤儿行由 `reconcileRecordings()` 在启动时清掉。
 */
export function getRecording(db: Db | null, root: string, videoId: unknown, unitIndex: unknown): Uint8Array | null {
  if (!db || typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) return null
  if (!Number.isInteger(unitIndex) || (unitIndex as number) < 0) return null

  const row = db
    .prepare('SELECT file FROM recordings WHERE video_id = ? AND unit_index = ?')
    .get(videoId, unitIndex) as { file: string } | undefined
  if (!row) return null

  try {
    return new Uint8Array(readFileSync(join(root, RECORDINGS_DIR, row.file)))
  } catch {
    return null
  }
}

/**
 * 存一句录音：写文件 + UPSERT 索引。返回写完之后的占用。
 *
 * **每句只保留最新一次**（§6.4）：主键是 (video_id, unit_index)，
 * 所以"重录覆盖"就是 UPSERT 的自然结果；文件名也是同一个，内容整体重写。
 * 一句里的后续片段也走这里——渲染进程每收到一段就把**整条**录音重编一遍发来，
 * 所以这里永远是"整文件覆盖"，不存在追加。
 *
 * ⚠️ **先写文件再写索引**。反过来的话，写文件失败会留下一行指向不存在文件的
 * 索引——界面上那一句显示"有录音"，点下去没有声音。
 *
 * ⚠️ **空间上限（§6.7）就在这里判**，不在 IPC 那一层、更不在渲染进程：
 * 渲染进程手上的占用是上一次回执里的快照，两句之间它永远是旧的；
 * 而"一个字节都不写"只有真正要写文件的这一侧保证得了。
 */
export function saveRecording(
  db: Db | null,
  root: string,
  raw: unknown,
  now: number,
  maxBytes: number,
  pass: RecordPass,
): RecordingSaveResponse {
  const usage = () => recordingUsage(db, maxBytes)
  /**
   * 入参一律当不可信（和 `videos:remove` 那条注释同一个立场）：
   * 这是**跨进程**边界，不是函数调用。坏入参在这里变成一个
   * `{ok:false}` 的回执，而不是一个抛进 ipcMain、在渲染侧变成
   * 没人接的 rejected promise 的异常——那种失败在界面上只表现为
   * "录音有时候就是不工作"。
   */
  const input = (raw ?? {}) as Partial<Record<keyof RecordingInput, unknown>>

  if (!db) {
    return {
      ok: false,
      reason: 'io',
      usage: usage(),
      error: error('RECORD_IO', '数据库没起来，这一句没存上'),
    }
  }

  const { videoId, unitIndex, bytes } = input
  if (typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) {
    return {
      ok: false,
      reason: 'bad-input',
      usage: usage(),
      error: error('RECORD_BAD_INPUT', '视频 id 不合法，这一句没存上'),
    }
  }
  if (!Number.isInteger(unitIndex) || (unitIndex as number) < 0) {
    return {
      ok: false,
      reason: 'bad-input',
      usage: usage(),
      error: error('RECORD_BAD_INPUT', '句子编号不合法，这一句没存上'),
    }
  }
  /**
   * 字节必须是真的二进制。
   *
   * 跨进程序列化把 Uint8Array 变成普通对象是**静默**的（`{0:1,1:2,…}`），
   * 不拦的话会被 `writeFileSync` 写成一个 `[object Object]` 式的垃圾文件：
   * 存得下、列得出、点开没声音。
   */
  const audio = asBytes(bytes)
  if (!audio || audio.length === 0) {
    return {
      ok: false,
      reason: 'bad-input',
      usage: usage(),
      error: error('RECORD_BAD_INPUT', '没有音频数据，这一句没存上'),
    }
  }

  /**
   * 空间上限（§6.7）。**在写文件之前**，所以拒掉的时候一个字节都没落盘。
   *
   * 放在坏入参检查**之后**是有意的：到顶时送进来一个非法 videoId，
   * 回的仍然是 `bad-input`。两个原因对用户的下一步完全不同
   * （一个是"去清理"，一个是我们自己的 bug），而界面只会把 reason
   * 对应的那句话说出来。
   */
  const key = `${videoId}:${unitIndex}`
  if (isRecordFull({ bytes: usage().bytes, maxBytes })) {
    // 同一句的这次跟读已经被放行过 → 让它录完（哪怕是它把线越过去的）
    if (pass.unit !== key) {
      /**
       * 换了一句 = 上一次跟读结束了，放行记号作废。
       *
       * 不清掉的话，"让这一句录完"会变成"这一句以后随便存"：
       * 用户在那一句上来回重读，占用会一直往上涨，而上限早就到了。
       */
      pass.unit = null
      const limit = RECORD_MAX_BYTES_LABEL[maxBytes] ?? formatBytes(maxBytes)
      return {
        ok: false,
        reason: 'full',
        usage: usage(),
        error: error(
          'RECORD_FULL',
          `录音已占用 ${formatBytes(usage().bytes)}，达到上限 ${limit}，这一句没存上。清理后才能继续录音。`,
        ),
      }
    }
  }
  // 这一句在这次跟读里被放行过了：后面的片段继续收（§6.2 一句可能好几段）
  pass.unit = key

  const file = `${videoId}/${unitIndex}.wav`
  try {
    mkdirSync(join(root, RECORDINGS_DIR, videoId), { recursive: true })
    writeFileSync(join(root, RECORDINGS_DIR, file), audio)
  } catch (e) {
    return {
      ok: false,
      reason: 'io',
      usage: usage(),
      error: error('RECORD_IO', `录音没写进磁盘：${e instanceof Error ? e.message : String(e)}`),
    }
  }

  db.prepare(
    `INSERT INTO recordings
       (video_id, unit_index, file, bytes, duration_ms, start_ms, end_ms, text, seg_sig, created_at)
     VALUES (@videoId, @unitIndex, @file, @bytes, @durationMs, @startMs, @endMs, @text, @segSig, @now)
     ON CONFLICT(video_id, unit_index) DO UPDATE SET
       file = excluded.file,
       bytes = excluded.bytes,
       duration_ms = excluded.duration_ms,
       start_ms = excluded.start_ms,
       end_ms = excluded.end_ms,
       text = excluded.text,
       seg_sig = excluded.seg_sig,
       created_at = excluded.created_at`,
  ).run({
    videoId,
    unitIndex,
    file,
    bytes: audio.length,
    durationMs: int(input.durationMs),
    startMs: int(input.startMs),
    endMs: int(input.endMs),
    text: typeof input.text === 'string' ? input.text : '',
    segSig: typeof input.segSig === 'string' ? input.segSig : null,
    now,
  })

  return { ok: true, usage: usage() }
}

/**
 * 删掉**一句**录音：文件 + 索引（§6.3 的「重录」）。返回有没有真的删掉东西。
 *
 * 「重录」为什么要真删、而不是等下一次存盘覆盖：点了「重录」之后如果用户
 * 没再读就走了（按「继续」、换视频），留着旧录音会让那一句看起来"还有录音"——
 * 而用户刚刚明确说了"这条不要了"。那条录音还会继续占着空间。
 *
 * ⚠️ 这是**第六条** `recording:*` 通道，TDD §10 原先只列了五条
 * （存 / 取 / 列出 / 删除全部 / 占用）。渲染进程碰不到文件，所以删一句这件事
 * 没有别的地方可做。§10 已回填（2026-10-16）。
 */
export function removeRecording(
  db: Db | null,
  root: string,
  videoId: unknown,
  unitIndex: unknown,
): boolean {
  if (!db || typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) return false
  if (!Number.isInteger(unitIndex) || (unitIndex as number) < 0) return false

  const row = db
    .prepare('SELECT file FROM recordings WHERE video_id = ? AND unit_index = ?')
    .get(videoId, unitIndex) as { file: string } | undefined

  // 先删索引再删文件：顺序反了的话，删文件成功而删索引失败会留下一条
  // 指向不存在文件的索引（界面说有录音、点下去没声音）
  const changes = db
    .prepare('DELETE FROM recordings WHERE video_id = ? AND unit_index = ?')
    .run(videoId, unitIndex).changes
  if (row) rmSync(join(root, RECORDINGS_DIR, row.file), { force: true })

  return changes > 0
}

/**
 * 删除**全部**录音：文件和索引（§6.1 的一键删除、§6.7 的「清理」）。
 * 返回删掉的条数。
 *
 * 整个 `recordings/` 目录直接删掉，不逐条删文件：逐条删会在
 * "索引里没有、磁盘上还在"的孤儿文件上漏掉——而那种残留永远占着空间，
 * 用户点了"删除全部"之后占用却降不到 0，看起来就像没删干净。
 */
export function clearRecordings(db: Db | null, root: string): number {
  let removed = 0
  if (db) {
    removed = (db.prepare('SELECT COUNT(*) AS n FROM recordings').get() as { n: number }).n
    db.prepare('DELETE FROM recordings').run()
  }
  rmSync(join(root, RECORDINGS_DIR), { recursive: true, force: true })
  return removed
}

/**
 * 删掉这些视频的录音**文件**（整个 `recordings/<videoId>/` 目录）。
 * 删视频时由 `removeVideos` 调用（§4A.2 / §6.4）。
 *
 * ⚠️ **索引行不在这里删**，在 `removeVideos` 那个事务里（和 videos / punctuation
 * 同一个事务）。分开的理由是两种残留的坏处不一样：
 *   · 先删行、再删文件，中间崩 → 剩下**孤儿文件**：启动时
 *     `reconcileRecordings()` 会清掉它（那条路本来就为这种残留准备的）；
 *   · 反过来（文件先没、行还在）→ 界面上那一句显示"有录音"、点下去没声音，
 *     而且要等到下次启动对账才消失。
 * 所以调用顺序是**先事务、后文件**，而且这个函数不该被单独调用。
 *
 * 路径照旧过白名单：`videoId` 要进 `join()`，一个 `../..` 就能删到
 * 应用数据目录外面去（和写文件那一侧同一个立场）。
 */
export function removeRecordingFiles(root: string, videoIds: readonly string[]): void {
  for (const videoId of videoIds) {
    if (!VIDEO_ID_RE.test(videoId)) continue
    rmSync(join(root, RECORDINGS_DIR, videoId), { recursive: true, force: true })
  }
}

/**
 * 对一遍索引和磁盘，把两边对不上的清掉。启动时跑一次。
 *
 * 为什么需要：写文件和写索引之间应用被杀掉（或者 DB 事务回滚），
 * 两边就会对不上。**两种残留的坏处不一样，但都不会报错**：
 *   · 索引在、文件不在 → 界面显示"这句有录音"，点下去没声音；
 *   · 文件在、索引没有 → 永远占着空间，而"删除全部录音"之外没有任何
 *     入口能清掉它（占用显示也会比实际小，上限就判不准了）。
 *
 * 返回清掉的数量，只用于日志。
 */
export function reconcileRecordings(db: Db | null, root: string): { rows: number; files: number } {
  const base = join(root, RECORDINGS_DIR)
  let rows = 0
  let files = 0

  if (db) {
    const all = db.prepare('SELECT video_id, unit_index, file FROM recordings').all() as Array<{
      video_id: string
      unit_index: number
      file: string
    }>
    const del = db.prepare('DELETE FROM recordings WHERE video_id = ? AND unit_index = ?')
    const known = new Set<string>()
    for (const row of all) {
      if (existsSync(join(base, row.file))) {
        known.add(row.file)
        continue
      }
      del.run(row.video_id, row.unit_index)
      rows += 1
    }

    if (existsSync(base)) {
      for (const dir of readdirSync(base)) {
        const dirPath = join(base, dir)
        if (!statSync(dirPath).isDirectory()) continue
        for (const name of readdirSync(dirPath)) {
          if (known.has(`${dir}/${name}`)) continue
          rmSync(join(dirPath, name), { force: true })
          files += 1
        }
      }
    }
  }

  return { rows, files }
}

/** Uint8Array / ArrayBuffer / Buffer 都收；别的一律当不可信 */
function asBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return null
}

/** 脏值记 0，不让一个 NaN 把 INSERT 整条打挂 */
function int(raw: unknown): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0
}
