import Database from 'better-sqlite3'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import {
  clearRecordings,
  effectiveMaxBytes,
  getRecording,
  listRecordings,
  newRecordPass,
  recordingUsage,
  removeRecordingFiles,
  reconcileRecordings,
  RECORDINGS_DIR,
  saveRecording,
  type RecordPass,
} from '../../electron/main/services/recordings'
import { isRecordFull, RECORD_MAX_BYTES_OPTIONS } from '@shared/record-config'
import type { RecordingInput } from '@shared/types'

/**
 * 录音的落盘与索引（v2-M4 §6.4）。
 *
 * 这一层用**临时库 + 临时目录**，不需要 electron：所以"存了没有、
 * 覆盖对不对、占用算得准不准、坏入参拦不拦"全都在 node 里几十毫秒跑完。
 * preload 有没有暴露、跨进程序列化之后形状还在不在，归 tests/e2e/recording.spec.ts。
 *
 * 不限上限的那一组一律传 `maxBytes: 0`；上限本身的行为（§6.7）在下面「录音空间上限」那一组。
 */

let root: string
let db: Db
/**
 * "这一次跟读的放行记号"（§6.7 的"越线那一句让它录完"）。
 *
 * 每条测试一个新的——它说的是**本次运行里**哪一句正在录，
 * 共用一个的话上一条测试越线的那一句会在下一条里继续被放行。
 */
let pass: RecordPass

const VIDEO = 'UF8uR6Z6KLc'
const NO_LIMIT = 0

function input(patch: Partial<RecordingInput> = {}): RecordingInput {
  return {
    videoId: VIDEO,
    unitIndex: 0,
    bytes: new Uint8Array([1, 2, 3, 4]),
    durationMs: 1700,
    startMs: 12_000,
    endMs: 14_000,
    text: 'This is a test of shadow reading.',
    segSig: 'v6:500',
    ...patch,
  }
}

const save = (patch: Partial<RecordingInput> = {}, maxBytes = NO_LIMIT, p: RecordPass = pass) =>
  saveRecording(db, root, input(patch), 1_700_000_000_000, maxBytes, p)

const files = (videoId = VIDEO) => {
  const dir = join(root, RECORDINGS_DIR, videoId)
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shadow-rec-'))
  db = openDb(join(root, 'shadow.db'))
  pass = newRecordPass()
})
afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

describe('存一句录音', () => {
  it('文件写在 recordings/<videoId>/<句号>.wav，字节逐字相同', () => {
    const bytes = new Uint8Array([9, 8, 7, 6, 5])
    const res = save({ unitIndex: 3, bytes })

    expect(res.ok).toBe(true)
    expect(files()).toEqual(['3.wav'])
    expect(
      new Uint8Array(readFileSync(join(root, RECORDINGS_DIR, VIDEO, '3.wav'))),
    ).toEqual(bytes)
  })

  it('索引里记下"录的时候那一句什么样"，供日后判失效', () => {
    save({ unitIndex: 2, startMs: 5000, endMs: 7000, text: 'hello there', segSig: 'v6:500' })

    const [entry] = listRecordings(db, VIDEO)
    expect(entry).toEqual({
      unitIndex: 2,
      bytes: 4,
      durationMs: 1700,
      startMs: 5000,
      endMs: 7000,
      text: 'hello there',
      segSig: 'v6:500',
      createdAt: 1_700_000_000_000,
    })
  })

  /**
   * **每句只保留最新一次**（§6.4 的保留策略）。
   * 一句里的后续片段也走这里（渲染进程每收到一段就把整条重编一遍发来），
   * 所以这里必须是"整文件覆盖"，不能追加、也不能多出一行索引。
   */
  it('同一句再存一次是覆盖：文件不涨、索引一行、字节和时长都是新的', () => {
    save({ unitIndex: 1, bytes: new Uint8Array([1]), durationMs: 800 })
    save({ unitIndex: 1, bytes: new Uint8Array([2, 2, 2, 2, 2, 2]), durationMs: 2400 })

    expect(files()).toEqual(['1.wav'])
    const list = listRecordings(db, VIDEO)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ bytes: 6, durationMs: 2400 })
    // 占用跟着**变成**新值，不是两次相加
    expect(recordingUsage(db, NO_LIMIT).bytes).toBe(6)
    expect(getRecording(db, root, VIDEO, 1)).toEqual(new Uint8Array([2, 2, 2, 2, 2, 2]))
  })

  it('不同句、不同视频各自一行一文件', () => {
    save({ unitIndex: 0 })
    save({ unitIndex: 1 })
    save({ videoId: 'NQSjGEYAbJE', unitIndex: 0 })

    expect(files()).toEqual(['0.wav', '1.wav'])
    expect(files('NQSjGEYAbJE')).toEqual(['0.wav'])
    expect(listRecordings(db, VIDEO).map((r) => r.unitIndex)).toEqual([0, 1])
    expect(listRecordings(db, 'NQSjGEYAbJE')).toHaveLength(1)
    expect(recordingUsage(db, NO_LIMIT)).toEqual({ bytes: 12, count: 3, maxBytes: 0 })
  })
})

describe('坏入参', () => {
  /**
   * ⚠️ 这是**跨进程**边界，入参一律当不可信（和 videos:remove 同一个立场）。
   * 每一条都断言"没写任何文件"——拦住了但顺手留下一个垃圾文件，
   * 比没拦更糟：它永远占着空间，而索引里找不到它。
   */
  const bad: Array<[string, Partial<RecordingInput>]> = [
    ['视频 id 带路径穿越', { videoId: '../../etc' as string }],
    ['视频 id 带斜杠', { videoId: 'abc/def' as string }],
    ['视频 id 不是字符串', { videoId: 42 as unknown as string }],
    ['句号是负数', { unitIndex: -1 }],
    ['句号不是整数', { unitIndex: 1.5 }],
    ['句号不是数字', { unitIndex: 'first' as unknown as number }],
    ['字节是普通对象（跨进程序列化掉了类型）', { bytes: { 0: 1, 1: 2 } as unknown as Uint8Array }],
    ['字节是空的', { bytes: new Uint8Array(0) }],
    ['字节是 null', { bytes: null as unknown as Uint8Array }],
  ]

  for (const [name, patch] of bad) {
    it(`${name} → ok:false，而且磁盘上一个文件都没多`, () => {
      const res = save(patch)

      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toBe('bad-input')
      expect(existsSync(join(root, RECORDINGS_DIR))).toBe(false)
      expect(recordingUsage(db, NO_LIMIT).count).toBe(0)
    })
  }

  /**
   * 路径穿越那条要**正面**确认一下：不是"碰巧拦住了"，
   * 而是应用数据目录外面确实什么都没多出来。
   */
  it('路径穿越没有在 userData 外面写出任何东西', () => {
    const outside = join(root, '..', `escaped-${process.pid}`)
    save({ videoId: `../escaped-${process.pid}` })
    expect(existsSync(outside)).toBe(false)
  })

  it('库没起来时 ok:false，不抛异常', () => {
    const res = saveRecording(null, root, input(), 1, NO_LIMIT, pass)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('io')
  })

  it('读 / 列 / 算占用在库没起来、id 不合法时都给空值而不是抛', () => {
    expect(listRecordings(null, VIDEO)).toEqual([])
    expect(listRecordings(db, '../x')).toEqual([])
    expect(getRecording(null, root, VIDEO, 0)).toBeNull()
    expect(getRecording(db, root, '../x', 0)).toBeNull()
    expect(getRecording(db, root, VIDEO, -1)).toBeNull()
    expect(recordingUsage(null, 123)).toEqual({ bytes: 0, count: 0, maxBytes: 123 })
  })
})

describe('取一句录音', () => {
  it('没录过的那一句给 null', () => {
    expect(getRecording(db, root, VIDEO, 7)).toBeNull()
  })

  /**
   * 索引在、文件不在 → 也给 null，而不是抛。
   * 抛的话回听按钮点下去会在渲染进程变成一个没人接的 rejection，
   * 界面上只表现为"点了没反应"。
   */
  it('索引在但文件被外部删了，给 null 不抛', () => {
    save({ unitIndex: 4 })
    rmSync(join(root, RECORDINGS_DIR, VIDEO, '4.wav'))

    expect(getRecording(db, root, VIDEO, 4)).toBeNull()
  })
})

describe('删除全部录音', () => {
  it('表清空、目录没了、占用归零，返回删掉的条数', () => {
    save({ unitIndex: 0 })
    save({ unitIndex: 1 })
    save({ videoId: 'NQSjGEYAbJE', unitIndex: 0 })

    expect(clearRecordings(db, root)).toBe(3)
    expect(existsSync(join(root, RECORDINGS_DIR))).toBe(false)
    expect(recordingUsage(db, NO_LIMIT)).toEqual({ bytes: 0, count: 0, maxBytes: 0 })
  })

  /**
   * 孤儿文件（索引里没有、磁盘上还在）也必须被清掉：
   * 逐条删文件的实现会漏掉它，于是用户点了"删除全部"占用却降不到 0。
   */
  it('连索引里没有的孤儿文件一起清掉', () => {
    save({ unitIndex: 0 })
    mkdirSync(join(root, RECORDINGS_DIR, 'orphanVid'), { recursive: true })
    writeFileSync(join(root, RECORDINGS_DIR, 'orphanVid', '9.wav'), new Uint8Array([1, 2]))

    clearRecordings(db, root)
    expect(existsSync(join(root, RECORDINGS_DIR))).toBe(false)
  })

  it('本来就没有录音时不报错，返回 0', () => {
    expect(clearRecordings(db, root)).toBe(0)
  })
})

/**
 * 对一遍索引和磁盘（启动时跑）。两种残留都**不会报错**，所以必须自动验：
 * 索引在文件不在 → 界面说有录音、点下去没声音；
 * 文件在索引没有 → 永远占着空间，占用算少了、上限就判不准。
 */
describe('启动时对账', () => {
  it('删掉指向不存在文件的索引行', () => {
    save({ unitIndex: 0 })
    save({ unitIndex: 1 })
    rmSync(join(root, RECORDINGS_DIR, VIDEO, '1.wav'))

    expect(reconcileRecordings(db, root)).toEqual({ rows: 1, files: 0 })
    expect(listRecordings(db, VIDEO).map((r) => r.unitIndex)).toEqual([0])
  })

  it('删掉没有索引的孤儿文件', () => {
    save({ unitIndex: 0 })
    writeFileSync(join(root, RECORDINGS_DIR, VIDEO, '42.wav'), new Uint8Array([7]))

    expect(reconcileRecordings(db, root)).toEqual({ rows: 0, files: 1 })
    expect(files()).toEqual(['0.wav'])
  })

  it('两边一致时一个字都不动', () => {
    save({ unitIndex: 0 })
    save({ unitIndex: 1 })

    expect(reconcileRecordings(db, root)).toEqual({ rows: 0, files: 0 })
    expect(files()).toEqual(['0.wav', '1.wav'])
    expect(listRecordings(db, VIDEO)).toHaveLength(2)
  })

  it('录音目录根本不存在时不报错', () => {
    expect(reconcileRecordings(db, root)).toEqual({ rows: 0, files: 0 })
  })
})

/**
 * 删掉某个视频的录音**文件**（删视频时用，§4A.2 / 第 7 步）。
 *
 * 索引行由 `removeVideos` 在它那个事务里删（见 recordings.ts 的注释），
 * 所以这一组只验文件那一半：**删对了范围、没越过白名单**。
 */
describe('删某个视频的录音文件', () => {
  it('只删这个视频的目录，别的视频一个文件都不动', () => {
    save({ unitIndex: 0 })
    save({ unitIndex: 1 })
    save({ videoId: 'NQSjGEYAbJE', unitIndex: 0 })

    removeRecordingFiles(root, [VIDEO])

    expect(existsSync(join(root, RECORDINGS_DIR, VIDEO))).toBe(false)
    expect(files('NQSjGEYAbJE')).toEqual(['0.wav'])
  })

  /**
   * ⚠️ 路径白名单照旧（和写文件那一侧同一个立场）：这个 id 会进 `join()`，
   * 一个 `../..` 就能把**应用数据目录外面**的目录整个删掉——
   * 而这是个 `rmSync(recursive)`，删错了没有任何挽回。
   */
  it('路径穿越的 id 一律跳过，userData 外面什么都没动', () => {
    const outside = join(root, '..', `rm-victim-${process.pid}`)
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'keep me')

    removeRecordingFiles(root, [`../rm-victim-${process.pid}`, 'abc/def', '..'])

    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    rmSync(outside, { recursive: true, force: true })
  })

  it('这个视频压根没有录音时不抛（录音默认是关的，这是最常见的一条路）', () => {
    expect(() => removeRecordingFiles(root, [VIDEO, 'NQSjGEYAbJE'])).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// 录音空间上限（§6.7，第 6 步）
// ---------------------------------------------------------------------------

/**
 * 判定**只在这一层**：主进程的 `recording:save` 入口（§6.7 的"判定时机"）。
 *
 * 为什么不在渲染进程判：渲染进程算出来的占用是上一次 IPC 回执里的快照，
 * 两句之间它永远是旧的；而"一个字节都不写"这件事只有真正要写文件的那一侧
 * 保证得了。渲染进程那边只是**显示**（提示条、徽标），显示错了最多难看，
 * 判错了就是悄悄写满磁盘。
 */
describe('录音空间上限（§6.7）', () => {
  const KB = 1024
  const LIMIT = 8 * KB
  /** n 个字节的"音频"。内容不重要，这一组验的全是字节数 */
  const bytes = (n: number) => new Uint8Array(n).fill(7)
  const used = (maxBytes = LIMIT) => recordingUsage(db, maxBytes).bytes

  /** 一句录音的文件有多大（判"有没有被这次覆盖"） */
  const sizeOf = (unitIndex: number) =>
    statSync(join(root, RECORDINGS_DIR, VIDEO, `${unitIndex}.wav`)).size

  /** 「不限」= 0：**永不提示、永不停止**（§6.7 最后一条） */
  it('「不限」永不拒，存到多大都 ok', () => {
    for (let i = 0; i < 5; i += 1) {
      expect(save({ unitIndex: i, bytes: bytes(10 * KB) }, NO_LIMIT).ok, `第 ${i} 句`).toBe(true)
    }
    expect(used(NO_LIMIT)).toBe(50 * KB)
  })

  /**
   * ⚠️ 这一组的核心：**已经到顶时，下一句一个字节都不写**（第 1 条要点）。
   *
   * "拒了但顺手留下一个文件"比不拒更糟：它永远占着空间，而索引里找不到它，
   * 用户点「删除全部」之后占用也降不到 0。
   */
  it('已经到顶时下一句被拒，而且磁盘上一个字节都没多', () => {
    save({ unitIndex: 0, bytes: bytes(10 * KB) }, LIMIT) // 这一句越线（见下一条：让它录完）
    expect(used()).toBe(10 * KB)

    const res = save({ unitIndex: 1, bytes: bytes(KB) }, LIMIT)

    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')
    expect(files()).toEqual(['0.wav'])
    expect(used()).toBe(10 * KB)
    expect(listRecordings(db, VIDEO).map((r) => r.unitIndex)).toEqual([0])
  })

  /**
   * **越线那一句让它录完**（第 2 条要点，2026-10-14 Xixi 定）。
   *
   * 一句跟读会分好几段到达（§6.2），每段都把整条重编一遍发来。
   * 判"下一段也拒"的话，用户正在读的那一句会**只存下前半句**——
   * 而界面上它是一条有录音、点开能播的句子，听起来就是自己读了一半。
   */
  it('越线的那一句继续存（后续片段照收），下一句才开始拒', () => {
    // 第一段还没到顶
    expect(save({ unitIndex: 4, bytes: bytes(6 * KB) }, LIMIT).ok).toBe(true)
    // 第二段把整条重写，这一下越过了上限 —— 仍然要收下
    expect(save({ unitIndex: 4, bytes: bytes(12 * KB) }, LIMIT).ok).toBe(true)
    expect(used()).toBe(12 * KB)
    expect(sizeOf(4)).toBe(12 * KB)

    // 下一句开始拒
    const next = save({ unitIndex: 5, bytes: bytes(KB) }, LIMIT)
    expect(next.ok).toBe(false)
    if (!next.ok) expect(next.reason).toBe('full')
    expect(files()).toEqual(['4.wav'])
  })

  /**
   * 下一句被拒 = 这一次跟读到此为止。再回头给越线那一句存也不行。
   *
   * 不收口的话，"让这一句录完"会变成"这一句以后随便存"——
   * 用户在那一句上来回重读，占用会一直往上涨，而上限已经到了。
   */
  it('下一句被拒之后，再回头存越线那一句也不行', () => {
    save({ unitIndex: 4, bytes: bytes(12 * KB) }, LIMIT)
    expect(save({ unitIndex: 5, bytes: bytes(KB) }, LIMIT).ok).toBe(false)

    const again = save({ unitIndex: 4, bytes: bytes(13 * KB) }, LIMIT)
    expect(again.ok).toBe(false)
    // 盘上还是越线那一次的 12KB，没被这次覆盖
    expect(sizeOf(4)).toBe(12 * KB)
  })

  /**
   * **启动时立刻生效**（第 3 条要点）：放行记号不过夜。
   *
   * 已经超出的库重开应用后，哪怕用户接着读的正是上次越线那一句，
   * 也该从第一句就拒——否则"重开一下就又能录一句"，上限形同虚设。
   */
  it('新的一次运行：已超出时第一句就被拒，哪怕它正是上次越线那一句', () => {
    save({ unitIndex: 4, bytes: bytes(12 * KB) }, LIMIT)

    const res = save({ unitIndex: 4, bytes: bytes(13 * KB) }, LIMIT, newRecordPass())

    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')
    expect(sizeOf(4)).toBe(12 * KB)
  })

  /**
   * **改小上限立刻生效**（§6.7 最后一条）。
   *
   * "停止保存"不是一个存起来的状态，而是"已用 ≥ 上限"算出来的——
   * 所以换一个更小的上限之后，下一句自然就存不进去了，
   * 不需要任何地方记一笔"现在禁了"（存起来的那种状态迟早和事实对不上）。
   */
  it('改小上限立刻生效：同一个库换个小上限，下一句就存不进去', () => {
    expect(save({ unitIndex: 0, bytes: bytes(10 * KB) }, 1024 * KB).ok).toBe(true)

    const res = save({ unitIndex: 1, bytes: bytes(KB) }, LIMIT)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('full')

    // 反过来也成立：上限改大，马上又能存
    expect(save({ unitIndex: 1, bytes: bytes(KB) }, 1024 * KB).ok).toBe(true)
  })

  it('清理之后恢复：删掉全部录音，下一句又存得进去', () => {
    save({ unitIndex: 0, bytes: bytes(10 * KB) }, LIMIT)
    expect(save({ unitIndex: 1, bytes: bytes(KB) }, LIMIT).ok).toBe(false)

    clearRecordings(db, root)

    expect(save({ unitIndex: 1, bytes: bytes(KB) }, LIMIT).ok).toBe(true)
    expect(used()).toBe(KB)
  })

  /**
   * 到顶时的坏入参仍然报 `bad-input`，不是 `full`。
   * 两个原因对用户的下一步完全不同（一个是去清理，一个是我们自己的 bug），
   * 而界面只会把 reason 对应的那句话说出来。
   */
  it('到顶时的坏入参报 bad-input，不是 full', () => {
    save({ unitIndex: 0, bytes: bytes(10 * KB) }, LIMIT)

    const res = save({ unitIndex: -1, bytes: bytes(KB) }, LIMIT)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('bad-input')
  })

  /** 拒掉的时候占用照样带回来：界面要据此显示"已占用 X / 上限 Y" */
  it('被拒的回执里带着占用和上限', () => {
    save({ unitIndex: 0, bytes: bytes(10 * KB) }, LIMIT)

    const res = save({ unitIndex: 1, bytes: bytes(KB) }, LIMIT)
    expect(res.usage).toEqual({ bytes: 10 * KB, count: 1, maxBytes: LIMIT })
    if (!res.ok) {
      expect(res.error.code).toBe('RECORD_FULL')
      // 说清楚"去清理"，不然用户只知道没录上、不知道该干什么
      expect(res.error.message).toContain('清理')
    }
  })
})

/**
 * "满了没有"只有一个出处（主进程判拒、界面弹提示条和徽标都问它）。
 * 两边各写一套的话，界面说"还没满"而主进程已经在拒，
 * 用户看到的是"录音标记好好的，但什么都没录下来"。
 */
describe('isRecordFull', () => {
  it('正好等于上限就算满（≥，不是 >）', () => {
    expect(isRecordFull({ bytes: 99, maxBytes: 100 })).toBe(false)
    expect(isRecordFull({ bytes: 100, maxBytes: 100 })).toBe(true)
    expect(isRecordFull({ bytes: 101, maxBytes: 100 })).toBe(true)
  })

  it('「不限」（0）永远不满，占用再大也一样', () => {
    expect(isRecordFull({ bytes: 0, maxBytes: 0 })).toBe(false)
    expect(isRecordFull({ bytes: 9_999_999_999, maxBytes: 0 })).toBe(false)
  })
})

/**
 * 测试开关 `SHADOW_RECORD_MAX_BYTES`（**只有主进程读**）。
 *
 * 没有它的话，验"到顶"要真的写 100MB 录音——一条用例几十秒、
 * 还要在 CI 的磁盘上来回折腾，于是这条路实际上就不会被自动验。
 */
describe('测试开关 SHADOW_RECORD_MAX_BYTES', () => {
  const [SMALL, MID, BIG, UNLIMITED] = RECORD_MAX_BYTES_OPTIONS

  it('没设 / 空串 / 脏值 → 原样用用户选的档位', () => {
    for (const raw of [undefined, '', '   ', 'abc', 'NaN', '-5']) {
      expect(effectiveMaxBytes(MID, raw), `${raw} 该原样`).toBe(MID)
    }
  })

  it('单个数字 → 所有限额档位一律当这个数', () => {
    expect(effectiveMaxBytes(SMALL, '4096')).toBe(4096)
    expect(effectiveMaxBytes(MID, '4096')).toBe(4096)
    expect(effectiveMaxBytes(BIG, '4096')).toBe(4096)
  })

  /** 逗号表：按档位顺序替换，于是"点一下小档位就满了"在 e2e 里验得到 */
  it('逗号表 → 按档位顺序替换', () => {
    const table = '4096,20480,40960,0'
    expect(effectiveMaxBytes(SMALL, table)).toBe(4096)
    expect(effectiveMaxBytes(MID, table)).toBe(20480)
    expect(effectiveMaxBytes(BIG, table)).toBe(40960)
  })

  /**
   * ⚠️ 「不限」**永不被替换**（§6.7：永不提示、永不停止）。
   * 这是测试开关唯一不能碰的一档——碰了的话，验"不限"的那条用例
   * 验的其实是"一个很小的上限"，而真实的「不限」永远没人验。
   */
  it('「不限」不受开关影响', () => {
    expect(effectiveMaxBytes(UNLIMITED, '4096')).toBe(0)
    expect(effectiveMaxBytes(UNLIMITED, '4096,20480,40960,8')).toBe(0)
  })

  it('档位不在表里（表给短了）→ 原样用档位', () => {
    expect(effectiveMaxBytes(BIG, '4096,20480')).toBe(BIG)
  })
})

/**
 * **带着历史数据的老库升级**，不是从空库跑。
 *
 * 用户的 shadow.db 是 v2-M3 那会儿建的：有视频、有字幕、有生词、有学习时长，
 * 但**没有 recordings 表**。升级之后要：新表建好、录音能存，而且
 * 老数据一行都不许少。
 */
describe('老库升级（库里已经有历史数据）', () => {
  it('v2-M3 的库补上 recordings 表，老数据一行不少', () => {
    const file = join(root, 'legacy.db')

    // 手搭一个"没有 recordings 表"的老库，并灌进历史数据
    const legacy = new Database(file)
    legacy.exec(`
      CREATE TABLE videos (
        id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL UNIQUE,
        url TEXT NOT NULL, title TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0,
        raw_captions TEXT, caption_source TEXT, has_word_timings INTEGER NOT NULL DEFAULT 0,
        punctuated INTEGER NOT NULL DEFAULT 0, segment_sig TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE study_days (day TEXT PRIMARY KEY, ms INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    `)
    legacy
      .prepare('INSERT INTO videos (video_id, url, title, created_at) VALUES (?, ?, ?, ?)')
      .run(VIDEO, 'https://y/1', '老视频', 1)
    legacy.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('shadow.pauseMs', '800')
    legacy
      .prepare('INSERT INTO study_days (day, ms, updated_at) VALUES (?, ?, ?)')
      .run('2026-10-14', 1_234_567, 1)
    expect(
      legacy.prepare("SELECT name FROM sqlite_master WHERE name = 'recordings'").get(),
    ).toBeUndefined()
    legacy.close()

    const upgraded = openDb(file)
    try {
      // 新表建出来了，录音存得进去
      const res = saveRecording(upgraded, root, input(), 1, NO_LIMIT, pass)
      expect(res.ok).toBe(true)
      expect(listRecordings(upgraded, VIDEO)).toHaveLength(1)

      // 老数据一行不少
      expect(upgraded.prepare('SELECT COUNT(*) n FROM videos').get()).toEqual({ n: 1 })
      expect(
        upgraded.prepare("SELECT value FROM settings WHERE key = 'shadow.pauseMs'").get(),
      ).toEqual({ value: '800' })
      expect(upgraded.prepare("SELECT ms FROM study_days WHERE day = '2026-10-14'").get()).toEqual({
        ms: 1_234_567,
      })
    } finally {
      upgraded.close()
    }
  })
})
