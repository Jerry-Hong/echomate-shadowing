import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '../../electron/main/services/db'
import { resolveLlmSettings } from '../../electron/main/services/llm/config'
import {
  readLlmSettings,
  readRecordConfig,
  readShadowConfig,
  readShadowSettings,
  readStudyBeep,
  readStudyGoalMs,
  readUiConfig,
  readVadConfig,
  writeLlmSettings,
  writeRecordConfig,
  writeShadowConfig,
  writeShadowSettings,
  writeStudyBeep,
  writeStudyGoalMs,
  writeUiConfig,
  writeVadConfig,
} from '../../electron/main/services/settings'
import { DEFAULT_MASK_CONFIG } from '@shared/mask-config'
import { DEFAULT_RECORD_CONFIG, RECORD_MAX_BYTES_OPTIONS } from '@shared/record-config'
import { DEFAULT_SHADOW_CONFIG, SHADOW_LIMITS } from '@shared/shadow-config'
import { DEFAULT_UI_CONFIG } from '@shared/ui-config'
import { STUDY_GOAL_MAX_MS } from '@shared/study-config'
import { DEFAULT_VAD_CONFIG, VAD_LIMITS } from '@shared/vad-config'

let dir: string
let db: Db

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shadow-settings-'))
  db = openDb(join(dir, 'test.db'))
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('settings 表', () => {
  it('没存过时返回空对象，交给 resolveLlmSettings 兜底', () => {
    expect(readLlmSettings(db)).toEqual({})
  })

  it('存了再读是同一份配置', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    expect(readLlmSettings(db)).toEqual({
      provider: 'anthropic',
      baseUrl: '',
      model: 'claude-opus-5',
    })
  })

  it('重复保存是覆盖，不会撑出多行', () => {
    writeLlmSettings(db, { provider: 'openai-compatible', baseUrl: 'https://a/v1', model: 'm1' })
    writeLlmSettings(db, { provider: 'openai-compatible', baseUrl: 'https://b/v1', model: 'm2' })

    expect(readLlmSettings(db).baseUrl).toBe('https://b/v1')
    expect(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'llm.%'").get()).toEqual({
      n: 3,
    })
  })

  it('存的时候把首尾空白去掉——地址末尾多一个空格会让 URL 拼错', () => {
    writeLlmSettings(db, { provider: 'openai-compatible', baseUrl: '  https://a/v1 ', model: ' m ' })
    expect(readLlmSettings(db)).toMatchObject({ baseUrl: 'https://a/v1', model: 'm' })
  })

  /**
   * 安全红线：settings 表是明文的（shadow.db 谁都能打开）。
   * key 必须走 keystore 单独加密存文件，这张表里不能有它的影子。
   */
  it('settings 表里不存 API key', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string
      value: string
    }>
    expect(rows.map((r) => r.key).sort()).toEqual(['llm.baseUrl', 'llm.model', 'llm.provider'])
    expect(rows.some((r) => /key|token|secret/i.test(r.key))).toBe(false)
  })

  it('存过的配置压过环境变量（与 resolveLlmSettings 合起来的实际效果）', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    const merged = resolveLlmSettings(readLlmSettings(db), {
      SHADOW_LLM_PROVIDER: 'openai-compatible',
      SHADOW_LLM_MODEL: 'gpt-4o-mini',
    })
    expect(merged).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5' })
  })
})

describe('跟读断句参数（M8）', () => {
  it('没存过时是默认值——而不是一堆 0', () => {
    expect(readShadowConfig(db)).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('存了再读是同一份', () => {
    writeShadowConfig(db, { pauseMs: 800 })
    expect(readShadowConfig(db)).toEqual({ pauseMs: 800 })
  })

  it('写入返回的是清洗后的值，设置页可以直接拿去回显', () => {
    expect(writeShadowConfig(db, { pauseMs: 99_999 })).toEqual({
      pauseMs: SHADOW_LIMITS.pauseMs.max,
    })
  })

  it('重复保存是覆盖，不会撑出多行', () => {
    writeShadowConfig(db, { pauseMs: 700 })
    writeShadowConfig(db, { pauseMs: 900 })
    expect(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'shadow.%'").get()).toEqual({
      n: 1,
    })
  })

  /**
   * 这三条对着**库里已经存在的旧数据**，不是从空库开始的。
   * 每条测试都开一个新库的话，"带着历史数据升级"这条真实路径一次都验不到：
   * 用户的 shadow.db 是 M1 那会儿建的，里面可能有任何东西。
   */
  it('旧库里没有 shadow.* 这几个键时照样能读（v0 早期库）', () => {
    // 模拟一个 M7 时期的库：有 LLM 和复习设置，但没有跟读参数
    db.prepare("INSERT INTO settings (key, value) VALUES ('review.pace', 'relaxed')").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('llm.model', 'gpt-4o-mini')").run()

    expect(readShadowConfig(db)).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('库里是手改过的脏值时回落到默认，不把断句搞碎', () => {
    for (const [k, v] of [
      ['shadow.pauseMs', 'abc'],
    ]) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(k, v)
    }
    expect(readShadowConfig(db)).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('只有一部分键存在时，缺的那些各自回默认', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('shadow.pauseMs', '800')").run()
    expect(readShadowConfig(db)).toEqual({ ...DEFAULT_SHADOW_CONFIG, pauseMs: 800 })
  })

  it('跟读参数和 LLM / 复习设置互不干扰', () => {
    writeLlmSettings(db, { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5' })
    writeShadowConfig(db, { pauseMs: 800 })

    expect(readLlmSettings(db)).toMatchObject({ model: 'claude-opus-5' })
    expect(readShadowConfig(db).pauseMs).toBe(800)
  })

  /** 安全红线同上：这几个键也在明文表里，别哪天有人往这儿塞点别的 */
  it('shadow.* 三个键之外不多写任何东西', () => {
    writeShadowConfig(db, DEFAULT_SHADOW_CONFIG)
    const keys = (db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>).map(
      (r) => r.key,
    )
    expect(keys.sort()).toEqual(['shadow.pauseMs'])
  })
})

describe('自动跟读参数（v1-M5）', () => {
  it('没存过时是默认值，而且总开关是关的', () => {
    expect(readVadConfig(db)).toEqual(DEFAULT_VAD_CONFIG)
    expect(readVadConfig(db).enabled).toBe(false)
  })

  it('存了再读是同一份', () => {
    writeVadConfig(db, { enabled: true, silenceMs: 1500 })
    expect(readVadConfig(db)).toMatchObject({ enabled: true, silenceMs: 1500 })
  })

  /**
   * 传进来的是**补丁**：跟读栏那个开关只送 `{enabled}`，
   * 不该把用户调过的灵敏度顺手刷回默认。
   */
  it('只写补丁里提到的字段，其余保持库里原值', () => {
    writeVadConfig(db, { sensitivity: 80, speechTimeoutMs: 15_000 })
    writeVadConfig(db, { enabled: true })

    expect(readVadConfig(db)).toEqual({
      enabled: true,
      silenceMs: DEFAULT_VAD_CONFIG.silenceMs,
      speechTimeoutMs: 15_000,
      sensitivity: 80,
    })
  })

  it('写入返回的是清洗后的值，设置页直接拿去回显', () => {
    expect(writeVadConfig(db, { speechTimeoutMs: 10 ** 9 }).speechTimeoutMs).toBe(
      VAD_LIMITS.speechTimeoutMs.max,
    )
  })

  /**
   * 对着**库里已经存在的旧数据**：用户的 shadow.db 是 M1 那会儿建的，
   * 升级到 v1-M5 时里面一个 shadow.vad.* 都没有。
   */
  it('v0 老库（没有任何 shadow.vad.* 键）读出来是默认值，自动跟读默认不开', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('shadow.pauseMs', '800')").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('review.pace', 'relaxed')").run()

    expect(readVadConfig(db)).toEqual(DEFAULT_VAD_CONFIG)
    // 老库升级不该莫名其妙开始要麦克风权限
    expect(readVadConfig(db).enabled).toBe(false)
  })

  it('库里是手改过的脏值时各自回落到默认', () => {
    for (const [k, v] of [
      ['shadow.vad.enabled', 'yes please'],
      ['shadow.vad.silenceMs', ''],
      ['shadow.vad.speechTimeoutMs', 'abc'],
      ['shadow.vad.sensitivity', 'NaN'],
    ]) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(k, v)
    }
    expect(readVadConfig(db)).toEqual(DEFAULT_VAD_CONFIG)
  })
})

describe('v2-M5 界面状态（视频库收起）', () => {
  it('没存过时是展开的', () => {
    expect(readUiConfig(db)).toEqual(DEFAULT_UI_CONFIG)
    expect(readUiConfig(db).libraryCollapsed).toBe(false)
  })

  it('收起 / 展开都存得住，布尔落成 1 / 0', () => {
    expect(writeUiConfig(db, { libraryCollapsed: true }).libraryCollapsed).toBe(true)
    expect(readUiConfig(db).libraryCollapsed).toBe(true)
    expect(
      (db.prepare("SELECT value FROM settings WHERE key = 'ui.library.collapsed'").get() as {
        value: string
      }).value,
    ).toBe('1')

    expect(writeUiConfig(db, { libraryCollapsed: false }).libraryCollapsed).toBe(false)
    expect(readUiConfig(db).libraryCollapsed).toBe(false)
  })

  /**
   * 老库升级：这个键从来没存过，读出来必须是"展开"，
   * 而不是把 null 当成某种 truthy 值。
   */
  it('老库里没有这个键时不会读成收起', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('review.pace', 'relaxed')").run()
    expect(readUiConfig(db).libraryCollapsed).toBe(false)
  })

  it('库里是脏值时回落到默认', () => {
    for (const v of ['maybe', '', 'NaN']) {
      db.prepare(
        "INSERT INTO settings (key, value) VALUES ('ui.library.collapsed', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(v)
      expect(readUiConfig(db).libraryCollapsed).toBe(false)
    }
    // 'false' 这种字符串也必须当成关——Boolean('false') 是 true
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('ui.library.collapsed', 'false') " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run()
    expect(readUiConfig(db).libraryCollapsed).toBe(false)
  })

  /**
   * 和 vad / mask / record 同一条约束：收一下视频库不该顺手把别的组
   * 也写进库里（设置页"一打开不往库里写东西"靠的就是这个）。
   */
  it('收视频库不会顺手落断句 / VAD / 遮盖 / 录音的键', () => {
    writeShadowSettings(db, { ui: { libraryCollapsed: true } })

    const keys = (
      db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>
    ).map((r) => r.key)
    expect(keys).toEqual(['ui.library.collapsed'])
  })
})

describe('shadow:getConfig / setConfig 的完整载荷', () => {
  it('读出来是断句 + VAD + 遮盖 + 录音 + 界面一份对象', () => {
    expect(readShadowSettings(db)).toEqual({
      ...DEFAULT_SHADOW_CONFIG,
      vad: DEFAULT_VAD_CONFIG,
      // v2-M2：同一条通道上多带一个字段，老形状 { pauseMs } / vad 原样还在（TDD §10）
      mask: DEFAULT_MASK_CONFIG,
      // v2-M4 录音按同一条路再加一个字段（§6.1），前面三段一个字没动
      record: DEFAULT_RECORD_CONFIG,
      // v2-M5 界面状态同样走这条路（§7.3），前面四段一个字没动
      ui: DEFAULT_UI_CONFIG,
    })
  })

  /**
   * 回归点：设置页"一打开不往库里写东西"是被 E2E 钉住的约束。
   * 整份对象写下去的话，拖一下断句滑块会连带落四个 VAD 键。
   */
  it('只写补丁里那一段：拖断句滑块不会顺手落 VAD 的键', () => {
    writeShadowSettings(db, { pauseMs: 900 })

    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys).toEqual(['shadow.pauseMs'])
  })

  it('只开自动跟读时，不会顺手把断句参数也落一行', () => {
    writeShadowSettings(db, { vad: { enabled: true } })

    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys).not.toContain('shadow.pauseMs')
    expect(keys.sort()).toEqual([
      'shadow.vad.enabled',
      'shadow.vad.sensitivity',
      'shadow.vad.silenceMs',
      'shadow.vad.speechTimeoutMs',
    ])
  })

  it('两段一起写也行，返回的是清洗后的完整视图', () => {
    const got = writeShadowSettings(db, { pauseMs: 700, vad: { sensitivity: 999 } })
    expect(got.pauseMs).toBe(700)
    expect(got.vad.sensitivity).toBe(VAD_LIMITS.sensitivity.max)
  })

  /**
   * v2-M2 遮盖走的是同一条通道。同一条约束对它也成立：
   * 切一下遮盖模式不该顺手把断句参数和四个 VAD 键也落进库里。
   */
  it('只改遮盖时，不会顺手落断句参数或 VAD 的键', () => {
    writeShadowSettings(db, { mask: { mode: 'all' } })

    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys.sort()).toEqual(['shadow.mask.mode', 'shadow.mask.ratio'])
  })

  it('遮盖是补丁式写入：只改比例不会把模式刷回默认', () => {
    writeShadowSettings(db, { mask: { mode: 'reveal' } })
    const got = writeShadowSettings(db, { mask: { ratio: 50 } })

    expect(got.mask).toEqual({ mode: 'reveal', ratio: 50 })
  })

  it('改断句参数不会动已经存好的遮盖设置', () => {
    writeShadowSettings(db, { mask: { mode: 'all', ratio: 50 } })
    const got = writeShadowSettings(db, { pauseMs: 800 })

    expect(got.mask).toEqual({ mode: 'all', ratio: 50 })
  })

  it('空补丁什么都不写', () => {
    writeShadowSettings(db, {})
    expect(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'shadow.%'").get()).toEqual({
      n: 0,
    })
  })

  /**
   * v2-M4 录音也走这同一条通道，所以同一条约束对它也必须成立。
   */
  it('只开录音时，不会顺手落断句 / VAD / 遮盖的键', () => {
    writeShadowSettings(db, { record: { enabled: true } })

    const keys = (
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all() as Array<{
        key: string
      }>
    ).map((r) => r.key)
    expect(keys.sort()).toEqual(['shadow.record.enabled', 'shadow.record.maxBytes'])
  })

  it('改别的不会动已经存好的录音设置', () => {
    writeShadowSettings(db, { record: { enabled: true, maxBytes: 0 } })
    const got = writeShadowSettings(db, { vad: { enabled: true }, mask: { mode: 'all' } })

    expect(got.record).toEqual({ enabled: true, maxBytes: 0 })
  })
})

// ---------------------------------------------------------------------------
// v2-M4 跟读录音（§6.1 / §6.7）
// ---------------------------------------------------------------------------

describe('录音设置（v2-M4）', () => {
  it('没存过 = 关着、上限 500MB', () => {
    expect(readRecordConfig(db)).toEqual(DEFAULT_RECORD_CONFIG)
    expect(readRecordConfig(db).enabled).toBe(false)
  })

  /**
   * 对着**库里已经存在的旧数据**（和 VAD 那一组同一个套路）：
   * 用户的 shadow.db 是 M3 那会儿的，里面一个 shadow.record.* 都没有。
   * 升级之后**不许**莫名其妙开始往磁盘上存录音。
   */
  it('v2-M3 的老库（带着历史数据、没有任何 shadow.record.* 键）升级后录音是关的', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('shadow.pauseMs', '800')").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('shadow.vad.enabled', '1')").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('study.timer.goalMs', '1800000')").run()

    expect(readRecordConfig(db)).toEqual(DEFAULT_RECORD_CONFIG)
    // 老库里存着的别的键一个都没被动过
    expect(readShadowConfig(db).pauseMs).toBe(800)
    expect(readVadConfig(db).enabled).toBe(true)
    expect(readStudyGoalMs(db)).toBe(1_800_000)
  })

  it("存了再读是同一个值；布尔 '0' / 'false' 都当关", () => {
    expect(writeRecordConfig(db, { enabled: true }).enabled).toBe(true)
    expect(readRecordConfig(db).enabled).toBe(true)

    for (const raw of ['0', 'false']) {
      db.prepare("UPDATE settings SET value = ? WHERE key = 'shadow.record.enabled'").run(raw)
      expect(readRecordConfig(db).enabled, `${raw} 该当成关`).toBe(false)
    }
  })

  it('补丁式写入：只改上限不会把开关刷回默认', () => {
    writeRecordConfig(db, { enabled: true })
    const got = writeRecordConfig(db, { maxBytes: RECORD_MAX_BYTES_OPTIONS[0] })

    expect(got).toEqual({ enabled: true, maxBytes: RECORD_MAX_BYTES_OPTIONS[0] })
  })

  /**
   * 上限脏值回**默认**而不是回 0。
   * 回 0 就是"不限"——把一个坏数据静默读成"随便存吧"，
   * 正好是这个设置存在的理由的反面。
   */
  it('上限脏值一律回默认 500MB，不会变成"不限"', () => {
    for (const raw of ['abc', '', 'NaN', '-1']) {
      db.prepare(
        "INSERT INTO settings (key, value) VALUES ('shadow.record.maxBytes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(raw)
      expect(readRecordConfig(db).maxBytes, `${raw} 该回默认`).toBe(DEFAULT_RECORD_CONFIG.maxBytes)
    }
  })

  it('0（不限）是一个合法档位，存得住、读得回', () => {
    expect(writeRecordConfig(db, { maxBytes: 0 }).maxBytes).toBe(0)
    expect(readRecordConfig(db).maxBytes).toBe(0)
  })

  /**
   * 不在档位上的值会被**吸附到最近的档位**，不是钳制。
   * 留一个 370MB 活着的话，设置页那四个按钮没有一个是选中态——
   * 用户看到的是"我明明设过上限，但这里一个都没亮"。
   */
  it('不在档位上的值吸附到最近的档位', () => {
    expect(writeRecordConfig(db, { maxBytes: 370 * 1024 * 1024 }).maxBytes).toBe(
      500 * 1024 * 1024,
    )
    expect(writeRecordConfig(db, { maxBytes: 99 * 1024 * 1024 }).maxBytes).toBe(100 * 1024 * 1024)
    // 比最大档位还大：给最宽的那一档，而不是悄悄变成"不限"
    expect(writeRecordConfig(db, { maxBytes: 99 * 1024 * 1024 * 1024 }).maxBytes).toBe(
      1024 * 1024 * 1024,
    )
  })
})

// ---------------------------------------------------------------------------
// v2.2 达成目标时响不响一声
// ---------------------------------------------------------------------------

describe('达成目标时响一声（v2.2）', () => {
  /** 默认关：没存过就是关，老用户升级之后也不会突然开始响 */
  it('没存过 = 关', () => {
    expect(readStudyBeep(db)).toBe(false)
  })

  it('开了读回来是开，关了读回来是关', () => {
    expect(writeStudyBeep(db, true)).toBe(true)
    expect(readStudyBeep(db)).toBe(true)
    expect(writeStudyBeep(db, false)).toBe(false)
    expect(readStudyBeep(db)).toBe(false)
  })

  /** 只认严格的 true：IPC 入参不可信，一个坏值不该把提示音打开 */
  it("脏值一律当关：'true' / 1 / null / 对象", () => {
    for (const dirty of ['true', 1, null, undefined, {}]) {
      writeStudyBeep(db, true)
      expect(writeStudyBeep(db, dirty)).toBe(false)
      expect(readStudyBeep(db)).toBe(false)
    }
  })

  it('库里的值被改坏了也当关', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('study.timer.beep', 'yes')").run()
    expect(readStudyBeep(db)).toBe(false)
  })

  it('只落 study.timer.beep 这一行，不动今日目标', () => {
    writeStudyGoalMs(db, 30 * 60_000)
    writeStudyBeep(db, true)
    const rows = db.prepare('SELECT key, value FROM settings ORDER BY key').all()
    expect(rows).toEqual([
      { key: 'study.timer.beep', value: '1' },
      { key: 'study.timer.goalMs', value: String(30 * 60_000) },
    ])
  })
})

// ---------------------------------------------------------------------------
// v2-M3 学习计时器的今日目标
// ---------------------------------------------------------------------------

describe('今日目标（v2-M3）', () => {
  it('没存过 = 不设目标', () => {
    expect(readStudyGoalMs(db)).toBe(0)
  })

  it('存了再读是同一个值，返回的是清洗后的值', () => {
    expect(writeStudyGoalMs(db, 30 * 60_000)).toBe(30 * 60_000)
    expect(readStudyGoalMs(db)).toBe(30 * 60_000)
  })

  it('脏值不许落盘：写进去的是清洗后的 0', () => {
    expect(writeStudyGoalMs(db, 'abc')).toBe(0)
    expect(db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get()).toEqual({
      value: '0',
    })
    expect(readStudyGoalMs(db)).toBe(0)
  })

  it('超过一天的目标钳到一天', () => {
    expect(writeStudyGoalMs(db, STUDY_GOAL_MAX_MS + 1)).toBe(STUDY_GOAL_MAX_MS)
  })

  /**
   * 和遮盖、VAD 同一条约束：改目标**只**落 study.timer.goalMs 这一行，
   * 不该顺手把跟读那几个键也写进去（它们各有各的"用户从没碰过"语义）。
   */
  it('改目标不会顺手落跟读 / 遮盖的键', () => {
    writeStudyGoalMs(db, 20 * 60_000)

    const keys = (db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>).map(
      (r) => r.key,
    )
    expect(keys).toEqual(['study.timer.goalMs'])
  })

  /** 反过来也成立：改跟读参数不会动已经设好的目标 */
  it('改跟读参数不会动已经设好的目标', () => {
    writeStudyGoalMs(db, 45 * 60_000)
    writeShadowSettings(db, { pauseMs: 800, vad: { enabled: true }, mask: { mode: 'all' } })

    expect(readStudyGoalMs(db)).toBe(45 * 60_000)
  })
})
