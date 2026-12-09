import { sanitizeAboutMe } from '@shared/about-me'
import { DEFAULT_REVIEW_CONFIG, paceOf } from '@shared/review'
import { sanitizeMaskConfig } from '@shared/mask-config'
import { sanitizeRecordConfig } from '@shared/record-config'
import { sanitizeStudyGoalMs } from '@shared/study-config'
import { sanitizeShadowConfig } from '@shared/shadow-config'
import { sanitizeUiConfig } from '@shared/ui-config'
import { sanitizeVadConfig } from '@shared/vad-config'
import type {
  LlmSettings,
  MaskConfig,
  RecordConfig,
  ReviewConfig,
  ShadowConfig,
  ShadowSettings,
  ShadowSettingsPatch,
  ShadowVadConfig,
  UiConfig,
} from '@shared/types'
import { isProviderKind } from './llm/config'
import type { Db } from './db'

/**
 * settings 表的读写（key-value）。
 *
 * ⚠️ 这里**只存非敏感配置**。API key 走 keystore.ts 单独加密存文件，
 * 不进这张表——数据库文件是明文的，任何能读到 shadow.db 的人都能读到它。
 */

const KEYS = {
  provider: 'llm.provider',
  baseUrl: 'llm.baseUrl',
  model: 'llm.model',
  reviewPace: 'review.pace',
  reviewDailyLimit: 'review.dailyLimit',
  shadowPauseMs: 'shadow.pauseMs',
  // v1-M5 自动跟读。不新增表、不新增 channel——settings 本来就是 key-value
  vadEnabled: 'shadow.vad.enabled',
  vadSilenceMs: 'shadow.vad.silenceMs',
  vadSpeechTimeoutMs: 'shadow.vad.speechTimeoutMs',
  vadSensitivity: 'shadow.vad.sensitivity',
  // v2-M2 字幕遮盖。同样不新增表、不新增 channel。
  // **种子不在这里**：每次选择都重新生成，存下来就不叫"重新洗牌"了（§4B.2）
  maskMode: 'shadow.mask.mode',
  maskRatio: 'shadow.mask.ratio',
  // v2-M3 学习计时器的今日目标。0 / 没存过 = 不设目标（§5.4）。
  // **只有目标进这张表**：今天累计在 study_days 表里，
  // 而"在不在计时"根本不落库（退出后下次打开一律是暂停，§5.2）
  studyGoalMs: 'study.timer.goalMs',
  // v2.2 达成目标时响不响一声。**默认关**：没存过 = 关，只有用户在设置页打开过才是 '1'
  studyBeep: 'study.timer.beep',
  // v2-M4 跟读录音（§6.1 / §6.7）。同样不新增表、不新增 channel。
  // **"停止保存"那个状态不在这里**：它是 占用 ≥ 上限 推出来的（§6.7），
  // 存一个标志位就得在清理、改上限、重启三处记得同步它
  recordEnabled: 'shadow.record.enabled',
  recordMaxBytes: 'shadow.record.maxBytes',
  // v2-M5 界面状态。**只记手动收起**——自动收起是从窗口宽度推出来的，
  // 存了就等于把窗口拖窄一次替用户改掉了偏好（理由见 shared/ui-config.ts）
  libraryCollapsed: 'ui.library.collapsed',
  /*
    ⚠️ 这里曾有 `dictOnlineAudio: 'dict.onlineAudio'`（v2.1-M2-5 在线真人发音），
    **v2.1-M7-5e 随功能一起删了**（ADR-8）。用过 2.1 开发版的库里可能还留着这个键，
    值是 '0' / '1'：**不迁移、不删、没人再读**（TDD §11）。别再拿这个键名做别的用途。
  */
  /*
    v2.1-M4-4「关于我」（§7.2）。缺省 = 空（占位提示不是值）。
    ⚠️ 它**会出境**（每次解词随请求发给 LLM 服务商），所以它和上面那些不一样：
    设置页必须一直写明这件事（`ABOUT_ME_PRIVACY`）。不放进 keystore 是因为它不是凭据——
    用户自己写、自己决定发给谁，加密存储挡不住的是"发出去"，而那正是它的用途。
  */
  aboutMe: 'lookup.aboutMe',
  /*
    v2.1-M5-3 生词本清理提示（§8.2）。「稍后再说」时记下的**条数**，再多 100 条才再提醒。
    没记过 = 没有这一行（不写空串）。条数掉回 1,000 以下时**删掉这一行**（作废），
    见 services/vocab.ts 的 `dropStaleCleanupNotice`。
  */
  cleanupNoticeAt: 'vocab.cleanupNoticeAt',
  /*
    钥匙串**上一次成功访问**时的应用版本号（不是密钥，也不含密钥的任何信息）。
    和当前版本一致 = 系统已经放行过这一版，界面不用再提前说明；
    没有这一行、或版本变了 = 下一次访问钥匙串前，界面要先说明系统会问什么。
    记版本而不是记一个 '1'：没有开发者签名的应用每次更新后系统都会重新确认一次。
  */
  // 键名刻意不带 key / token / secret 字样：settings 表是明文的，有用例按键名扫这张表
  keychainOkVersion: 'secureStore.okVersion',
} as const

function get(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

function set(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

/** 读出已保存的部分配置；没存过的字段不出现，交给 resolveLlmSettings 去补 */
export function readLlmSettings(db: Db): Partial<LlmSettings> {
  const provider = get(db, KEYS.provider)
  const baseUrl = get(db, KEYS.baseUrl)
  const model = get(db, KEYS.model)

  return {
    ...(isProviderKind(provider) ? { provider } : {}),
    ...(baseUrl !== null ? { baseUrl } : {}),
    ...(model !== null ? { model } : {}),
  }
}

export function writeLlmSettings(db: Db, settings: LlmSettings): void {
  const tx = db.transaction(() => {
    set(db, KEYS.provider, settings.provider)
    set(db, KEYS.baseUrl, settings.baseUrl.trim())
    set(db, KEYS.model, settings.model.trim())
  })
  tx()
}

// ---------------------------------------------------------------------------
// M7 复习配置
// ---------------------------------------------------------------------------

/**
 * 复习节奏 + 每日上限。
 *
 * 和 LLM 设置分开两组读写，不合并成一个大对象：
 * 合并了就得改 settings:get / settings:save 的返回形状，
 * 而那两条通道已经有设置页和一整组 E2E 压在上面了。
 */
export function readReviewConfig(db: Db): ReviewConfig {
  const rawLimit = Number(get(db, KEYS.reviewDailyLimit))
  // 脏数据（手改过表、旧版本留下的值）一律回落到默认：
  // 一个 NaN 或负数上限会算出一个空队列，而界面上只会显示"今天没有要复习的"。
  const dailyLimit = Number.isFinite(rawLimit)
    ? Math.max(0, Math.floor(rawLimit))
    : DEFAULT_REVIEW_CONFIG.dailyLimit

  return {
    pace: paceOf(get(db, KEYS.reviewPace)),
    dailyLimit: get(db, KEYS.reviewDailyLimit) === null ? DEFAULT_REVIEW_CONFIG.dailyLimit : dailyLimit,
  }
}

export function writeReviewConfig(db: Db, config: ReviewConfig): void {
  const tx = db.transaction(() => {
    set(db, KEYS.reviewPace, paceOf(config.pace))
    set(db, KEYS.reviewDailyLimit, String(Math.max(0, Math.floor(config.dailyLimit || 0))))
  })
  tx()
}

// ---------------------------------------------------------------------------
// M8 跟读断句参数
// ---------------------------------------------------------------------------

/**
 * 跟读断句参数（pauseMs / maxWords / maxDurationMs）。
 *
 * 读的时候一定要过 sanitizeShadowConfig，不能直接 Number() 了事：
 * 这张表在磁盘上是明文的 SQLite，值可能是旧版本写的、手改的、甚至空字符串。
 * 一个 NaN 的 maxWords 会让断句把每个词都切成一句，而界面上只表现为
 * "断句怎么突然这么碎"，没有任何报错指向这里。
 */
export function readShadowConfig(db: Db): ShadowConfig {
  return sanitizeShadowConfig({ pauseMs: get(db, KEYS.shadowPauseMs) })
}

/** 写之前同样清洗一遍：坏值不许落盘，读的那一侧也就不必替它兜底两次 */
export function writeShadowConfig(db: Db, config: Partial<ShadowConfig>): ShadowConfig {
  const clean = sanitizeShadowConfig(config)
  const tx = db.transaction(() => {
    set(db, KEYS.shadowPauseMs, String(clean.pauseMs))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// v1-M5 自动跟读（VAD）
// ---------------------------------------------------------------------------

/**
 * VAD 参数。和断句参数同住 settings 表、同走 `shadow:getConfig` 那条通道，
 * 但**读写分开两个函数**——原因见 ShadowSettingsPatch 的注释：
 * 拖断句滑块不该顺手把四个 VAD 键也写进库里。
 */
export function readVadConfig(db: Db): ShadowVadConfig {
  return sanitizeVadConfig({
    enabled: get(db, KEYS.vadEnabled),
    silenceMs: get(db, KEYS.vadSilenceMs),
    speechTimeoutMs: get(db, KEYS.vadSpeechTimeoutMs),
    sensitivity: get(db, KEYS.vadSensitivity),
  })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writeVadConfig(db: Db, patch: Partial<ShadowVadConfig>): ShadowVadConfig {
  const clean = sanitizeVadConfig({ ...readVadConfig(db), ...patch })
  const tx = db.transaction(() => {
    // 布尔存 '1'/'0' 而不是 'true'/'false'：这张表是明文 SQLite，
    // 出问题时 SELECT 出来一眼能看懂，读的那侧两种写法都认（见 sanitizeVadConfig）
    set(db, KEYS.vadEnabled, clean.enabled ? '1' : '0')
    set(db, KEYS.vadSilenceMs, String(clean.silenceMs))
    set(db, KEYS.vadSpeechTimeoutMs, String(clean.speechTimeoutMs))
    set(db, KEYS.vadSensitivity, String(clean.sensitivity))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// v2-M2 字幕遮盖
// ---------------------------------------------------------------------------

/**
 * 遮盖模式与比例。和 VAD 一样**读写分开两个函数**：
 * 切一下遮盖模式不该顺手把断句参数和四个 VAD 键也写进库里。
 */
export function readMaskConfig(db: Db): MaskConfig {
  return sanitizeMaskConfig({
    mode: get(db, KEYS.maskMode),
    ratio: get(db, KEYS.maskRatio),
  })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writeMaskConfig(db: Db, patch: Partial<MaskConfig>): MaskConfig {
  const clean = sanitizeMaskConfig({ ...readMaskConfig(db), ...patch })
  const tx = db.transaction(() => {
    set(db, KEYS.maskMode, clean.mode)
    set(db, KEYS.maskRatio, String(clean.ratio))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// v2-M3 学习计时器的今日目标
// ---------------------------------------------------------------------------

/**
 * 今日目标（毫秒）。0 = 不设目标。
 *
 * 和遮盖、VAD 一样**单独一组读写**，而且**不挂在 `shadow:getConfig` 上**
 * （§5.4）：计时器在 tab 栏所有页面都显示，不该为了读一个目标值
 * 去取一整份跟读配置；反过来，改一下目标也不该顺手落断句和 VAD 的键。
 */
export function readStudyGoalMs(db: Db): number {
  return sanitizeStudyGoalMs(get(db, KEYS.studyGoalMs))
}

/** 写之前同样清洗一遍，坏值不许落盘。返回清洗后的值供界面回显 */
export function writeStudyGoalMs(db: Db, raw: unknown): number {
  const clean = sanitizeStudyGoalMs(raw)
  set(db, KEYS.studyGoalMs, String(clean))
  return clean
}

/**
 * 达成目标时响不响一声（v2.2）。只认 `'1'` 是开：没存过、存坏了都当关——
 * 一个坏值把提示音读成"开"，用户会在毫无准备时听到一声响。
 */
export function readStudyBeep(db: Db): boolean {
  return get(db, KEYS.studyBeep) === '1'
}

/** 只认严格的 `true`（IPC 入参不可信）。返回落库后的值供界面回显 */
export function writeStudyBeep(db: Db, raw: unknown): boolean {
  const on = raw === true
  set(db, KEYS.studyBeep, on ? '1' : '0')
  return on
}

// ---------------------------------------------------------------------------
// v2-M4 跟读录音
// ---------------------------------------------------------------------------

/**
 * 录音开关 + 空间上限。和 VAD、遮盖一样**读写分开两个函数**：
 * 开一下录音不该顺手把断句和四个 VAD 键也写进库里。
 */
export function readRecordConfig(db: Db): RecordConfig {
  return sanitizeRecordConfig({
    enabled: get(db, KEYS.recordEnabled),
    maxBytes: get(db, KEYS.recordMaxBytes),
  })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writeRecordConfig(db: Db, patch: Partial<RecordConfig>): RecordConfig {
  const clean = sanitizeRecordConfig({ ...readRecordConfig(db), ...patch })
  const tx = db.transaction(() => {
    // 布尔存 '1'/'0'，沿用 v1 约定（读的那侧两种写法都认）
    set(db, KEYS.recordEnabled, clean.enabled ? '1' : '0')
    set(db, KEYS.recordMaxBytes, String(clean.maxBytes))
  })
  tx()
  return clean
}

// ---------------------------------------------------------------------------
// v2-M5 界面状态
// ---------------------------------------------------------------------------

/**
 * 视频库收起状态。和前面几组一样**读写分开两个函数**：
 * 收一下视频库不该顺手把断句、VAD、遮盖、录音的键都写进库里。
 */
export function readUiConfig(db: Db): UiConfig {
  return sanitizeUiConfig({ libraryCollapsed: get(db, KEYS.libraryCollapsed) })
}

/** 传进来的是**补丁**：没提到的字段保持库里原值，而不是被默认值刷掉 */
export function writeUiConfig(db: Db, patch: Partial<UiConfig>): UiConfig {
  const clean = sanitizeUiConfig({ ...readUiConfig(db), ...patch })
  // 布尔存 '1'/'0'，沿用 v1 约定（读的那侧两种写法都认）
  set(db, KEYS.libraryCollapsed, clean.libraryCollapsed ? '1' : '0')
  return clean
}

/** `shadow:getConfig` 的完整视图：断句 + VAD + 遮盖 + 录音 + 界面 */
export function readShadowSettings(db: Db): ShadowSettings {
  return {
    ...readShadowConfig(db),
    vad: readVadConfig(db),
    mask: readMaskConfig(db),
    record: readRecordConfig(db),
    ui: readUiConfig(db),
  }
}

/**
 * `shadow:setConfig`。**只写补丁里出现的那部分**。
 *
 * 这不是洁癖：设置页"一打开不往库里写东西"是被 E2E 钉住的约束
 * （写了就再也分不出"从没碰过"和"手动选了默认值"）。整份对象写下去的话，
 * 拖一下断句滑块会连带落四个 VAD 键，那条用例当场变红——而它是对的。
 */
export function writeShadowSettings(db: Db, patch: ShadowSettingsPatch): ShadowSettings {
  const tx = db.transaction(() => {
    if (patch.pauseMs !== undefined) writeShadowConfig(db, { pauseMs: patch.pauseMs })
    if (patch.vad !== undefined) writeVadConfig(db, patch.vad)
    if (patch.mask !== undefined) writeMaskConfig(db, patch.mask)
    if (patch.record !== undefined) writeRecordConfig(db, patch.record)
    if (patch.ui !== undefined) writeUiConfig(db, patch.ui)
  })
  tx()
  return readShadowSettings(db)
}

// ---------------------------------------------------------------------------
// v2.1-M4-4「关于我」
// ---------------------------------------------------------------------------

/**
 * 读的时候也清理一次：库里那个值可能是手改过的、或者将来别的入口忘了拦的超长值。
 * 不清的话它会原样拼进提示词——那一层虽然还会再清一次，但设置页上显示的
 * 会是一段"存着 800 字、计数却说最多 500"的东西。
 */
export function readAboutMe(db: Db): string {
  return sanitizeAboutMe(get(db, KEYS.aboutMe))
}

/** 返回**实际存下的**值（清理之后的），界面拿它回填，免得显示的和存的不一样 */
export function writeAboutMe(db: Db, text: unknown): string {
  const clean = sanitizeAboutMe(text)
  set(db, KEYS.aboutMe, clean)
  return clean
}

// ---------------------------------------------------------------------------
// v2.1-M5-3 生词本清理提示
// ---------------------------------------------------------------------------

/**
 * 「稍后再说」记下的条数。没记过、或者库里是脏值（非整数 / 负数 / 空串）一律当 **null**：
 * 脏值当成数字用的话，NaN 会让 `total >= NaN + 100` 永远是 false——
 * 表现是"再也不提醒了"，不报错。
 */
export function readCleanupNoticeAt(db: Db): number | null {
  const raw = get(db, KEYS.cleanupNoticeAt)
  if (raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : null
}

export function writeCleanupNoticeAt(db: Db, total: number): void {
  set(db, KEYS.cleanupNoticeAt, String(Math.max(0, Math.floor(total))))
}

/** 作废：删掉这一行，而不是写空串（"没记过"只有一种样子） */
export function clearCleanupNoticeAt(db: Db): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(KEYS.cleanupNoticeAt)
}

/** 钥匙串上一次成功访问时的应用版本；没成功过是 null */
export function readKeychainOkVersion(db: Db): string | null {
  return get(db, KEYS.keychainOkVersion)
}

export function writeKeychainOkVersion(db: Db, version: string): void {
  set(db, KEYS.keychainOkVersion, version)
}
