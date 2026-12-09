/**
 * `npm run shots` —— 把查词卡片的各种状态截成图（v2.1-M2-4）。
 *
 * ## 为什么要有这个脚本
 *
 * 界面文案和层次**只能靠眼睛验**（记忆点：界面文案的缺陷断言抓不到——
 * 空白会被归一化，没人正面看过的那行字怎么写都绿）。而 Xixi 经常不在这台
 * 机器前，所以"我手点一遍看看"不成立：截图必须**可复现、可发送**。
 *
 * ## 它和 npm run dev:tmp 的关系
 *
 * 用的是**同一个临时 userData 目录和同一份种子数据**（`scripts/dev-tmp.mjs`
 * 的那个固定路径），所以看到的内容和手动跑 dev:tmp 一样。
 * 区别只是这里由 playwright 驱动、跑的是构建产物而不是 Vite dev server。
 *
 * ⚠️ **绝不碰真实数据目录**（协作规则 3）。
 *
 * ## 它为什么进仓库
 *
 * M2-5 的发音、M3 的流式都要再出一轮截图。2026-10-26 那次 spike 脚本留在
 * scratchpad、一周后被系统回收（§5.1c），这次不想再来一次。
 *
 * 用法：
 *   npm run shots              # 全部重截
 *   npm run shots -- 03        # 只截编号以 03 开头的那张
 */
import { _electron, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
// ⚠️ 相对路径 + 显式 .ts：这个脚本由 node 直接跑，不认 @shared 别名
import { PROMPT_VERSION } from '../shared/prompt-version.ts'
import { insertBulkVocab, type BulkVocabOptions } from '../tests/fixtures/bulk-vocab.ts'

const ROOT = resolve(import.meta.dirname, '..')
const OUT = join(ROOT, 'artifacts', 'shots')
/** 和 scripts/dev-tmp.mjs 同一个固定路径 */
const USER_DATA = join(tmpdir(), 'echomate-dev-userdata')
const FIXTURE = join(ROOT, 'tests', 'fixtures', 'punctuated-en.json3')
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const want = (name: string) => only.length === 0 || only.some((o) => name.startsWith(o))

/** 种一份干净的临时库。和 dev:tmp 用同一个种子脚本，表结构永远和应用一致 */
function seed() {
  rmSync(USER_DATA, { recursive: true, force: true })
  mkdirSync(USER_DATA, { recursive: true })
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'seed-dev-db.ts'), USER_DATA], {
    stdio: 'inherit',
    cwd: ROOT,
  })
  if (r.status !== 0) throw new Error('种子脚本失败')
}

interface LaunchOpts {
  /** false = 把所有供应商相关的环境变量拿掉，模拟"没配 key" */
  llm?: boolean
  /** 替身的模式：'ok' 正常、'auth' key 被拒（给「出错后」那张） */
  llmMode?: 'ok' | 'auth' | 'bad'
  /** 设了就是 dict.db 的唯一候选；指向不存在的文件 = 模拟词典不在 */
  dictPath?: string
  /**
   * 流式替身每片之间等多少毫秒。
   * ⚠️ **"边生成边显示"的那几张图只有在这里给了缝之后才截得到**：
   * 0 延迟的替身在一个 tick 里把全文吐完，中间态根本不存在（§6.2 的注释）。
   */
  streamMs?: number
  /** 吐完第几片之后挂住不动 —— 给「还在等供应商（已 Xs）」那张 */
  stallAfter?: number
  /** 吐完第几片之后撞上长度上限 —— 给「写到一半被截断」那张（v2.1-M4-3） */
  truncateAfter?: number
  /**
   * 录音上限四档换成测试量级（`SHADOW_RECORD_MAX_BYTES`，只有主进程读；e2e 的 `recordMaxBytes` 同一条缝）。
   * 给 51 用：不缩的话要真的写满 500MB 才弹得出「清理」的确认框。
   */
  recordMaxBytes?: string
}

async function launch(opts: LaunchOpts = {}) {
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
    SHADOW_USER_DATA: USER_DATA,
    SHADOW_FAKE_PLAYER: '1',
    SHADOW_FIXTURE_CAPTIONS: FIXTURE,
    SHADOW_PUNCTUATE: '1',
    SHADOW_NO_NETWORK: '1',
    // 截的是卡片，不是首次启动引导
    SHADOW_ONBOARDED: '1',
    // 也不是启动加载画面和只出现一次的提示
    SHADOW_SPLASH: '0',
    SHADOW_TIPS: '0',
    NODE_ENV: 'test',
  }
  // ⚠️ 词典**不设替身**：截图要看真词典给的中文释义，替身只有固定音标
  delete env.SHADOW_FAKE_DICT
  if (opts.dictPath) env.SHADOW_DICT_PATH = opts.dictPath
  else delete env.SHADOW_DICT_PATH

  if (opts.streamMs) env.SHADOW_FAKE_STREAM_MS = String(opts.streamMs)
  else delete env.SHADOW_FAKE_STREAM_MS
  if (opts.stallAfter) env.SHADOW_FAKE_STREAM_STALL = String(opts.stallAfter)
  else delete env.SHADOW_FAKE_STREAM_STALL
  if (opts.truncateAfter) env.SHADOW_FAKE_STREAM_TRUNCATE = String(opts.truncateAfter)
  else delete env.SHADOW_FAKE_STREAM_TRUNCATE
  if (opts.recordMaxBytes) env.SHADOW_RECORD_MAX_BYTES = opts.recordMaxBytes
  else delete env.SHADOW_RECORD_MAX_BYTES

  if (opts.llm === false) {
    for (const k of [
      'SHADOW_FAKE_LLM',
      'SHADOW_LLM_PROVIDER',
      'SHADOW_LLM_BASE_URL',
      'SHADOW_LLM_MODEL',
      'SHADOW_LLM_API_KEY',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
    ]) {
      delete env[k]
    }
  } else {
    env.SHADOW_FAKE_LLM = opts.llmMode ?? 'ok'
  }

  const app = await _electron.launch({ args: [join(ROOT, 'out', 'main', 'index.js')], env, cwd: ROOT })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  // 够高，免得查词那一列被视口裁掉（第一轮 09-saw 就是这么缺了半块）
  await page.setViewportSize({ width: 1280, height: 1500 })
  return { app, page }
}

/**
 * 30~32 用：重新种一份 dev:tmp 种子（v2.0 旧格式卡片）→ 启动 → 截图 → 关掉后读一遍临时库，
 * 把"清掉了什么、留下了什么"打到终端，和截图对着看。
 * （不监听主进程的 `[migrate]` 日志：它在窗口出来之前就打完了，`launch()` 返回时已经错过。）
 * `testId` 给了就只截那个元素，没给就截 1280×800 的整个窗口。
 */
async function shootUpgrade(name: string, prepare: (page: Page) => Promise<void>, testId?: string) {
  seed()
  const { app, page } = await launch()
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await prepare(page)
    mkdirSync(OUT, { recursive: true })
    const path = join(OUT, `${name}.png`)
    if (testId) await page.getByTestId(testId).screenshot({ path })
    else await page.screenshot({ path })
    console.log('  ✓', path)
  } finally {
    await app.close()
  }
  const db = new Database(join(USER_DATA, 'shadow.db'), { readonly: true })
  try {
    const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n
    const marker = db.prepare("SELECT value FROM settings WHERE key = 'migration.v21.purged'").get() as
      | { value: string }
      | undefined
    console.log(
      `    启动之后的临时库：生词卡 ${n('SELECT COUNT(*) AS n FROM vocab_items')} · ` +
        `复习进度 ${n('SELECT COUNT(*) AS n FROM review_state')} · ` +
        `学习记录 ${n('SELECT COUNT(*) AS n FROM study_days')} 天 · ` +
        `视频 ${n('SELECT COUNT(*) AS n FROM videos')} · ` +
        `今日目标 ${(db.prepare("SELECT value FROM settings WHERE key = 'study.timer.goalMs'").get() as { value: string } | undefined)?.value ?? '无'} ms · ` +
        `标记 ${marker?.value ?? '未写'}`,
    )
  } finally {
    db.close()
  }
}

/**
 * 33~34 用：收藏一张 `college` → 进复习页 → 看答案 → 截整个复习页（v2.1-M5-2）。
 * @param withExplain true = 先「AI 解词」跑完再收藏；false = 不点 AI，只收词典部分
 */
async function shootReview(name: string, withExplain: boolean) {
  seed()
  const { app, page } = await launch()
  try {
    await loadTranscript(page)
    if (withExplain) {
      await startExplain(page, 'college')
      await settled(page, 'done')
    } else {
      await selectText(page, 'college')
      await page.getByTestId('lookup-trigger').click()
      await page.getByTestId('dict-block').waitFor()
    }
    await page.getByTestId('lookup-save').click()
    await page.locator('[data-testid="lookup-save"][data-saved="true"]').waitFor()
    await page.getByTestId('lookup-close').click()

    await page.getByTestId('tab-review').click()
    await page.locator('[data-testid="review-page"][data-status="ready"]').waitFor()
    await page.getByTestId('review-reveal').click()
    await page.getByTestId('review-answer').waitFor()

    mkdirSync(OUT, { recursive: true })
    const path = join(OUT, `${name}.png`)
    await page.getByTestId('review-page').screenshot({ path })
    console.log('  ✓', path)
  } finally {
    await app.close()
  }
}

/**
 * 35~38 用：生词本 1,000 条清理提示（v2.1-M5-4 §8.2）。
 *
 * 重新种 dev 种子 → 启动（旧卡被升级清库清掉、标记写上）→ `insertBulkVocab` 直接写 1,000 张 2.1 格式的卡 →
 * 重新加载窗口（顶栏复习角标读到 1000）→ 查 `college` → 等提示出来 → `act` 做各张图自己的操作。
 * 和 e2e 同一个种卡函数（tests/fixtures/bulk-vocab.ts）。
 * @param whole true = 截整个窗口（37 要连顶栏的复习角标一起看）；false = 只截查词卡片
 */
async function shootCleanup(
  name: string,
  bulk: BulkVocabOptions,
  act: (page: Page) => Promise<void>,
  whole = false,
) {
  seed()
  const { app, page } = await launch()
  try {
    const db = new Database(join(USER_DATA, 'shadow.db'))
    try {
      insertBulkVocab(db, bulk)
    } finally {
      db.close()
    }
    await page.reload()
    await page.locator('[data-ready="true"]:visible').first().waitFor()
    if (whole) await page.setViewportSize({ width: 1280, height: 900 })
    await loadTranscript(page)
    await selectText(page, 'college')
    await page.getByTestId('lookup-trigger').click()
    await page.getByTestId('dict-block').waitFor()
    await page.locator('[data-testid="vocab-cleanup"][data-state="prompt"]').waitFor()
    await act(page)

    mkdirSync(OUT, { recursive: true })
    const path = join(OUT, `${name}.png`)
    if (whole) await page.screenshot({ path })
    else await page.locator('.lookup-card').screenshot({ path })
    console.log('  ✓', path)
  } finally {
    await app.close()
  }
}

async function loadTranscript(page: Page) {
  await page.getByTestId('url-input').fill(URL)
  await page.getByTestId('load-button').click()
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor({ timeout: 60_000 })
}

/** 划选全文里的一段文字。和 tests/e2e/fixtures.ts 的 selectText 同一招 */
async function selectText(page: Page, needle: string) {
  await page.evaluate((text: string) => {
    const body = document.querySelector('[data-testid="transcript-body"]')
    if (!body) throw new Error('全文视图还没出来')
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.textContent ?? '').indexOf(text)
      if (i < 0) continue
      const range = document.createRange()
      range.setStart(n, i)
      range.setEnd(n, i + text.length)
      const sel = globalThis.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      // ⚠️ mouseup 要发在**文字所在的那个元素**上，发给整个面板捕捉不到
      n.parentElement?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return
    }
    throw new Error(`全文里找不到「${text}」`)
  }, needle)
  await page.getByTestId('lookup-trigger').waitFor()
}

/** 划词 → 点「AI 解词」。不等终态，让各张图自己决定等什么 */
async function startExplain(page: Page, needle: string) {
  await selectText(page, needle)
  await page.getByTestId('lookup-trigger').click()
  await page.getByTestId('dict-block').waitFor()
  await page.getByTestId('lookup-ai').click()
}

/** 等讲解到某个终态 */
function settled(page: Page, status: 'done' | 'cancelled' | 'error') {
  return page
    .locator(`[data-testid="explain"][data-status="${status}"]`)
    .waitFor({ timeout: 30_000 })
}

/**
 * 清空讲解缓存。
 *
 * ⚠️ **每张"要看生成过程"的图都得先清一次。**
 * 这些图共用同一个临时库，前一张跑完就把 `college` 的讲解写进去了——
 * 下一张再查同一个词会**直接命中缓存、一片都不流**，于是
 * 「边生成边显示」「取消」「还在等供应商」三张全都截成一张静止的完成态，
 * 而且不报错（截图脚本只会说"元素等不到"，不会告诉你为什么）。
 */
function clearExplains() {
  const db = new Database(join(USER_DATA, 'shadow.db'))
  try {
    db.prepare('DELETE FROM ai_explains').run()
  } finally {
    db.close()
  }
}

/**
 * 往临时库里塞一篇"别的视频生成的"讲解（给「缓存命中」那两张）。
 *
 * ⚠️ 必须在 `launch()` **之前**调：应用一起来就会打开这个库。
 * ⚠️ `prompt_version` 要和 `PROMPT_VERSION` 一致，否则按未命中处理、当场重新生成。
 */
function seedExplain(row: {
  key: string
  term: string
  videoId: string | null
  videoTitle: string | null
  context: string | null
  text: string
}) {
  const db = new Database(join(USER_DATA, 'shadow.db'))
  try {
    db.prepare(
      `INSERT OR REPLACE INTO ai_explains
         (key, kind, term, video_id, video_title, context, provider, model, prompt_version, text, created_at)
       VALUES (?, 'word', ?, ?, ?, ?, 'openai-compatible', 'gpt-4o', ?, ?, ?)`,
    ).run(
      row.key,
      row.term,
      row.videoId,
      row.videoTitle,
      row.context,
      // ⚠️ 不许写死。写死的后果在这里**不会变红**，只会把"缓存命中"那几张
      // 截成"正在生成…" —— 而那正是要给人看的图
      PROMPT_VERSION,
      row.text,
      Date.now(),
    )
  } finally {
    db.close()
  }
}

/**
 * 直接改临时库里的「关于我」（v2.1-M4-4）。`null` = 删掉这一行（= 从没填过）。
 * ⚠️ 必须在 `launch()` 之前调；每张图自己定起点，不依赖上一张留下了什么。
 */
function setAboutMe(value: string | null) {
  const db = new Database(join(USER_DATA, 'shadow.db'))
  try {
    if (value === null) db.prepare("DELETE FROM settings WHERE key = 'lookup.aboutMe'").run()
    else
      db.prepare(
        "INSERT INTO settings (key, value) VALUES ('lookup.aboutMe', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(value)
  } finally {
    db.close()
  }
}

/** 截设置页里的一段：从 `fromTestId` 的顶到 `toTestId` 的底（两者都在设置面板里） */
async function shootSettingsRange(page: Page, name: string, fromTestId: string, toTestId: string) {
  mkdirSync(OUT, { recursive: true })
  const path = join(OUT, `${name}.png`)
  const from = await page.getByTestId(fromTestId).boundingBox()
  const to = await page.getByTestId(toTestId).boundingBox()
  if (!from || !to) throw new Error(`${name}：找不到要截的区域`)
  await page.screenshot({
    path,
    clip: { x: from.x, y: from.y, width: from.width, height: to.y + to.height - from.y + 8 },
  })
  console.log('  ✓', path)
}

/**
 * 只截查词卡片本身，不截整页——整页里卡片只占一小块，看不清层次。
 * @param withSearch 连搜索框一起截（只有看搜索框那张要）
 */
async function shootCard(page: Page, name: string, withSearch = false) {
  mkdirSync(OUT, { recursive: true })
  const path = join(OUT, `${name}.png`)
  await page.locator(withSearch ? '.play-main' : '.lookup-card').screenshot({ path })
  console.log('  ✓', path)
}

/**
 * 39~43 用：打卡（v2.1-M6-2 §9.5）。
 *
 * 重新种 dev 种子（最近 12 天里 7 天有记录、两个空档、今天 23 分钟、目标 30 分钟）→ 启动 → `prepare` →
 * 截图。`mode = 'topbar'` 截顶栏那一条（整宽 × 52），并把 tabs 偏离窗口正中多少 px 打到终端；
 * `mode = 'panel'` 截"计时器 + 打卡按钮 + 浮层"那一块（从顶上到浮层底边）。
 */
async function shootCheckin(
  name: string,
  width: number,
  mode: 'topbar' | 'panel',
  prepare: (page: Page) => Promise<void>,
) {
  seed()
  const { app, page } = await launch()
  try {
    await page.setViewportSize({ width, height: mode === 'topbar' ? 750 : 900 })
    await page.locator('[data-testid="study-elapsed"]', { hasText: '23:00' }).waitFor()
    await prepare(page)
    mkdirSync(OUT, { recursive: true })
    const path = join(OUT, `${name}.png`)
    if (mode === 'topbar') {
      const tabs = (await page.getByTestId('tabs').boundingBox())!
      const off = tabs.x + tabs.width / 2 - width / 2
      await page.screenshot({ path, clip: { x: 0, y: 0, width, height: 52 } })
      console.log('  ✓', path)
      console.log(`    tabs 中心偏离窗口正中 ${off >= 0 ? '+' : ''}${off.toFixed(1)}px（正 = 偏右）`)
    } else {
      await page.locator('[data-testid="checkin-panel"][data-status="ready"]').waitFor()
      const panel = (await page.getByTestId('checkin-panel').boundingBox())!
      const timer = (await page.getByTestId('study-timer').boundingBox())!
      const x = Math.max(0, Math.min(panel.x, timer.x) - 12)
      const right = Math.min(width, panel.x + panel.width + 12)
      await page.screenshot({ path, clip: { x, y: 0, width: right - x, height: panel.y + panel.height + 12 } })
      console.log('  ✓', path)
    }
  } finally {
    await app.close()
  }
}

const shots: Array<{ name: string; run: () => Promise<void> }> = [
  {
    name: '01-word-exact',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'college')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('dict-block').waitFor()
        await shootCard(page, '01-word-exact')
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '02-lemma',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'stories')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('dict-block').waitFor()
        await shootCard(page, '02-lemma')
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '03-abbrev',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await page.getByTestId('dict-search-input').fill('gonna')
        await page.getByTestId('dict-search-go').click()
        await page.getByTestId('dict-block').waitFor()
        await shootCard(page, '03-abbrev')
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '04-miss',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, "else's")
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('dict-miss').waitFor()
        await shootCard(page, '04-miss')
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '05-sentence',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'I never graduated from college.')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('lookup-save-blocked').waitFor()
        await shootCard(page, '05-sentence')
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '06-no-key',
    run: async () => {
      const { app, page } = await launch({ llm: false })
      try {
        await loadTranscript(page)
        await selectText(page, 'college')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('dict-block').waitFor()
        await page.getByTestId('lookup-ai').click()
        await page.getByTestId('lookup-error').waitFor()
        await shootCard(page, '06-no-key')
      } finally {
        await app.close()
      }
    },
  },
  {
    /*
      整屏：**输入一个词回车之后**，搜索框和结果卡片要能同时看见。
      只截一个空输入框看不出它和下面那张卡片的关系（Xixi 2026-11-05 要的）。
    */
    name: '07-search',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await page.getByTestId('dict-search-input').fill('serendipity')
        await page.getByTestId('dict-search-input').press('Enter')
        await page.getByTestId('dict-block').waitFor()
        await shootCard(page, '07-search', true)
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '08-dict-and-ai',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'college')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('dict-block').waitFor()
        await page.getByTestId('lookup-ai').click()
        await page.getByTestId('ai-generated').waitFor()
        await shootCard(page, '08-dict-and-ai')
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '09-saw',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await page.getByTestId('dict-search-input').fill('saw')
        await page.getByTestId('dict-search-go').click()
        await page.getByTestId('dict-also').waitFor()
        await shootCard(page, '09-saw')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 朗读按钮：和音标在同一行（§5.4）。
     * ⚠️ M7-5e 之前按钮上还标「系统朗读 / 真人发音」，删了在线真人发音之后不再标（ADR-8）；
     * M7-5e 之后的样子另拍 52。
     */
    name: '11-speak',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'college')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('speak').waitFor()
        await shootCard(page, '11-speak')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 整句：不查词典，但能朗读整句 —— 这是影子跟读应用，整句朗读就是练习本身 */
    name: '12-speak-sentence',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'I never graduated from college.')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('speak').waitFor()
        await shootCard(page, '12-speak-sentence')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 发音设置。⚠️ M7-5e 之前这里有「在线真人发音」开关；删掉之后的样子另拍 54（ADR-8） */
    name: '13-audio-settings',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await page.getByTestId('settings-open').click()
        await page.getByTestId('audio-settings').waitFor()
        mkdirSync(OUT, { recursive: true })
        await page
          .locator('[data-testid="audio-settings"]')
          .screenshot({ path: join(OUT, '13-audio-settings.png') })
        console.log('  ✓', join(OUT, '13-audio-settings.png'))
      } finally {
        await app.close()
      }
    },
  },
  /*
    ───────────────────────────────────────────────────────────────────────
    v2.1-M3-4 的讲解块（TDD §6.7 的 14~24）

    ⚠️ **讲解正文来自 M3 的占位 prompt：内容是占位的，风格在 M4（§7.1）。**
    这一轮要看的是**管道和层次**——边生成边显示、取消之后留下什么、
    来源提示说得清不清楚、收藏那句话有没有把"讲解没被存"说明白。
    ───────────────────────────────────────────────────────────────────────
  */
  {
    /** 14 边生成边显示：已经有文字 + 活动指示 + 取消，三样同时在画面上 */
    name: '14-streaming',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ streamMs: 140 })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        // 等到确实出了几片字，这一帧才是"边生成边显示"
        await page.locator('[data-testid="explain-text"]').waitFor()
        await page.waitForTimeout(900)
        await shootCard(page, '14-streaming')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 15 生成完成：整篇 + 「AI 生成（模型名）」+ 收藏 */
    name: '15-explain-done',
    run: async () => {
      clearExplains()
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'done')
        await shootCard(page, '15-explain-done')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 16 取消后：保留已生成的部分 + 「已取消…没有保存」+「重新生成」 */
    name: '16-cancelled',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ streamMs: 140 })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await page.locator('[data-testid="explain-text"]').waitFor()
        await page.waitForTimeout(900)
        await page.getByTestId('explain-cancel').click()
        await settled(page, 'cancelled')
        await shootCard(page, '16-cancelled')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 17 出错后：⚠️ **词典内容仍在**（§5.3e ⑤ 的教训）+ 错误文案 + 去设置 */
    name: '17-explain-error',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ llmMode: 'auth' })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'error')
        await shootCard(page, '17-explain-error')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 18 跨视频命中：「这段讲解来自视频《XXX》中的这句：……」
     * 旁边就是「针对当前视频重新解词」（Xixi 2026-11-06 定，要一眼可见）。
     */
    name: '18-cache-cross-video',
    run: async () => {
      clearExplains()
      seedExplain({
        key: 'college',
        term: 'college',
        videoId: 'rEj-7XpQQS4',
        videoTitle: '[种子] A Day in My Life as a Developer',
        context:
          'I dropped out of college after six months because I had no idea what I wanted to do with my life.',
        text: [
          '**college** /ˈkɑːlɪdʒ/',
          '',
          '**核心意思**：大学 / 学院（这是上一个视频里生成的那一篇，内容为占位）。',
          '',
          '**在这个视频里**：说话人用它指自己读了半年就退掉的那所学校。',
        ].join('\n'),
      })
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'done')
        await shootCard(page, '18-cache-cross-video')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 19 重新解词之后：来源提示消失（这篇就是本视频的了），内容是新的 */
    name: '19-regenerated',
    run: async () => {
      clearExplains()
      seedExplain({
        key: 'college',
        term: 'college',
        videoId: 'rEj-7XpQQS4',
        videoTitle: '[种子] A Day in My Life as a Developer',
        context: 'I dropped out of college after six months.',
        text: '（上一个视频里生成的旧讲解，点「针对当前视频重新解词」之后应该被覆盖）',
      })
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'done')
        await page.getByTestId('explain-regenerate-here').click()
        /*
          ⚠️ 不能等 `status="streaming"`：这一轮没给分片间隔，整条流在一个 tick 里
          跑完，那个中间态**根本来不及出现**（第一版就是这么卡死 30 秒的）。
          等"来源提示消失"才是这次重新解词真正留下的痕迹——
          这一篇已经是本视频的了，那句话不该再有。
        */
        await page.locator('[data-testid="explain-origin"]').waitFor({ state: 'detached' })
        await settled(page, 'done')
        await shootCard(page, '19-regenerated')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 20 卡住：「还在等供应商回应（已 Xs）」。
     * §14 那条风险的正面证据——出了几个字然后供应商不说话了，
     * 这种情形真实网络上撞不到，只能靠替身造。
     */
    name: '20-stalled',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ streamMs: 120, stallAfter: 3 })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        // 阈值是 8 秒（STALL_NOTICE_MS），等到那句话真的出现为止
        await page.getByTestId('explain-stall').waitFor({ timeout: 20_000 })
        await shootCard(page, '20-stalled')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 22 没配 key 时点「AI 解词」：⚠️ 词典内容仍然完整（§5.5 的硬要求） */
    name: '22-no-key-explain',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ llm: false })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'error')
        await shootCard(page, '22-no-key-explain')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 23 词形折叠命中（Xixi 2026-11-06 加的）：
     * 查 `went`，界面要说清「你查的是 went（go 的过去式）」。
     * ⚠️ 中文名在主进程翻译好，界面拿不到 ECDICT 的原始键 `p`。
     */
    name: '23-folded',
    run: async () => {
      clearExplains()
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await page.getByTestId('dict-search-input').fill('went')
        await page.getByTestId('dict-search-go').click()
        await page.getByTestId('dict-block').waitFor()
        await page.getByTestId('lookup-ai').click()
        await settled(page, 'done')
        await shootCard(page, '23-folded')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 24 生成中点收藏（Xixi 2026-11-06 加的）：
     * 只收词典部分，**界面要让人看出讲解没被存**——
     * 不说清的表现是用户以为讲解跟着进了生词本，复习时才发现是空的。
     */
    name: '24-save-while-streaming',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ streamMs: 140 })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await page.locator('[data-testid="explain-text"]').waitFor()
        await page.waitForTimeout(700)
        await page.getByTestId('lookup-save').click()
        await page.locator('[data-testid="lookup-save"][data-saved="true"]').waitFor()
        await shootCard(page, '24-save-while-streaming')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 21 设置页「清除全部 AI 解词记录」（v2.1-M3-5）。
     *
     * ⚠️ 截的是**确认态**：这一组里最要紧的那行字（"生词本不受影响"）
     * 只在确认框里出现，而它决定了用户敢不敢点这颗按钮
     * （见 ExplainSettings 文件头）。条数那一行同一张图里也看得见。
     */
    name: '21-clear-explains',
    run: async () => {
      // 先种两条缓存：条数是 0 的话，这一组看起来像个禁用的空壳
      seedExplain({
        key: 'college',
        term: 'college',
        videoId: 'UF8uR6Z6KLc',
        videoTitle: 'Steve Jobs 2005 Stanford Commencement Address',
        context: 'I never graduated from college.',
        text: '【college 的讲解正文（占位）】',
      })
      seedExplain({
        key: 'graduate',
        term: 'graduate',
        videoId: null,
        videoTitle: null,
        context: null,
        text: '【graduate 的讲解正文（占位）】',
      })
      const { app, page } = await launch()
      try {
        await page.getByTestId('settings-open').click()
        await page.locator('[data-testid="explain-settings"][data-count="2"]').waitFor()
        await page.getByTestId('explain-clear').click()
        await page.getByTestId('explain-confirm').waitFor()
        mkdirSync(OUT, { recursive: true })
        const path = join(OUT, '21-clear-explains.png')
        await page.getByTestId('explain-settings').screenshot({ path })
        console.log('  ✓', path)
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 25 生词本里看到那篇讲解（v2.1-M3-5）。
     *
     * ⚠️ 这是"讲解真的存进去了"**唯一看得见**的地方：库里有一行
     * 和屏幕上读得到，是两件事（§2.4）。
     * 卡片上半部分的词典内容是**重新查出来的**（不入库），下半部分的讲解
     * 是收藏时拷进去的快照——两样来路不同的东西要在一张卡上看着像一体的。
     */
    name: '25-vocab-explain',
    run: async () => {
      clearExplains()
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'done')
        await page.getByTestId('lookup-save').click()
        await page.locator('[data-testid="lookup-save"][data-saved="true"]').waitFor()

        await page.getByTestId('tab-vocab').click()
        await page.locator('[data-testid="vocab-page"][data-status="ready"]').waitFor()
        await page.getByTestId('vocab-open').first().click()
        await page.getByTestId('vocab-detail').waitFor()

        mkdirSync(OUT, { recursive: true })
        const path = join(OUT, '25-vocab-explain.png')
        // 连着列表那一行一起截：讲解挂在哪一条词下面，这件事要看得出来
        await page.getByTestId('vocab-item').first().screenshot({ path })
        console.log('  ✓', path)
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 26 写到一半被截断（v2.1-M4-3）。
     *
     * 要看的三件，断言都抓不到：半篇留在上面、错误块紧贴在它下面而不是盖住它；
     * 文案只陈述发生了什么、**不暗示重新生成就能好**（Xixi 2026-11-13 定）；
     * 按钮叫「重新生成」。收藏按钮应该是「收藏（仅词典部分）」。
     */
    name: '26-truncated',
    run: async () => {
      clearExplains()
      const { app, page } = await launch({ truncateAfter: 8 })
      try {
        await loadTranscript(page)
        await startExplain(page, 'college')
        await settled(page, 'error')
        await shootCard(page, '26-truncated')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 27「关于我」空状态（v2.1-M4-4）。连着上面的「LLM 供应商」一起截：
     * 隐私说明里那句「上面配置的 LLM 服务商」指的就是它，隔开了这句话就指不到东西。
     * 要看：占位提示逐字是 PRD §9.2 那句；隐私说明和"改了不自动重写"两句都在、读得顺。
     */
    name: '27-about-me-empty',
    run: async () => {
      setAboutMe(null)
      const { app, page } = await launch()
      try {
        await page.getByTestId('settings-open').click()
        await page.locator('[data-testid="about-me-settings"][data-loaded="true"]').waitFor()
        await shootSettingsRange(page, '27-about-me-empty', 'settings-panel', 'about-me-settings')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** 28 填好、保存之后：计数、「已保存」、文字在框里怎么折行 */
    name: '28-about-me-saved',
    run: async () => {
      setAboutMe(null)
      const { app, page } = await launch()
      try {
        await page.getByTestId('settings-open').click()
        await page.locator('[data-testid="about-me-settings"][data-loaded="true"]').waitFor()
        await page
          .getByTestId('about-me-input')
          .fill('在美国生活，做软件开发，正在学 AI 工程。平时看科技播客和产品发布会，想多积累职场和技术讨论里的口语表达。')
        await page.getByTestId('about-me-save').click()
        await page.locator('[data-testid="about-me-result"][data-ok="true"]').waitFor()
        await shootSettingsRange(page, '28-about-me-saved', 'about-me-settings', 'about-me-settings')
      } finally {
        await app.close()
      }
    },
  },
  {
    /**
     * 29 超过 500 字：计数变提醒色、保存变灰、一句提示——而框里用户写的一个字都没被截。
     * 要看：这是"提醒"不是"报错"（浅黄，不是红），和 M4-3 的截断提醒同一档。
     */
    name: '29-about-me-over',
    run: async () => {
      setAboutMe(null)
      const { app, page } = await launch()
      try {
        await page.getByTestId('settings-open').click()
        await page.locator('[data-testid="about-me-settings"][data-loaded="true"]').waitFor()
        const line = '在美国生活，做软件开发，正在学 AI 工程。'
        // 22 字一句 × 23 = 506 字：超了一点点，是最常见的那种"写多了"
        await page.getByTestId('about-me-input').fill(line.repeat(23))
        await page.locator('[data-testid="about-me-count"][data-over="true"]').waitFor()
        await shootSettingsRange(page, '29-about-me-over', 'about-me-settings', 'about-me-settings')
      } finally {
        await app.close()
      }
    },
  },
  /*
    30~32 升级清库（v2.1-M5-1 §8.3）。

    三张都**先重新种一份 dev:tmp 种子**（4 张 v2.0 旧格式卡片 + 1 张句子卡 + 7 天学习记录，
    今天 23 分钟），再启动：看到的就是"一个 2.0 的库第一次被 2.1 打开"。
    主进程那行 `[migrate] …` 日志原样打到终端，和截图对着看。
    要看的：生词本 / 复习页是**正常的空态**（不是报错、不是白屏）；顶栏今天的 23:00 还在。
  */
  {
    name: '30-upgrade-vocab-empty',
    run: async () => {
      await shootUpgrade('30-upgrade-vocab-empty', async (page) => {
        await page.getByTestId('tab-vocab').click()
        await page.locator('[data-testid="vocab-page"][data-status="ready"]').waitFor()
        await page.getByTestId('vocab-empty').waitFor()
      })
    },
  },
  {
    name: '31-upgrade-review-empty',
    run: async () => {
      await shootUpgrade('31-upgrade-review-empty', async (page) => {
        await page.getByTestId('tab-review').click()
        await page.locator('[data-testid="review-page"][data-status="ready"]').waitFor()
        await page.getByTestId('review-done').waitFor()
      })
    },
  },
  {
    name: '32-upgrade-study-kept',
    run: async () => {
      await shootUpgrade(
        '32-upgrade-study-kept',
        async (page) => {
          await page.locator('[data-testid="study-elapsed"]', { hasText: '23:00' }).waitFor()
        },
        'topbar',
      )
    },
  },
  /*
    33~34 复习页显示什么（v2.1-M5-2 §8.1）。

    同一个词 `college`，两种收藏法：33 先「AI 解词」跑完再收藏，34 不点 AI 直接收藏（仅词典）。
    都是重新种一份 dev 种子再启动（旧卡被升级清库清掉，复习队列里只有这一张），
    然后进复习页、点「看答案」，截整个复习页。
    要看的：33 讲解整篇都在、上面是词典块；34 只有词典块，没有「AI 生成」那行；两张都没有 AI 按钮。
  */
  {
    name: '33-review-with-explain',
    run: async () => {
      await shootReview('33-review-with-explain', true)
    },
  },
  {
    name: '34-review-dict-only',
    run: async () => {
      await shootReview('34-review-dict-only', false)
    },
  },
  /*
    35~38 生词本 1,000 条清理提示（v2.1-M5-4 §8.2）。都是 1,000 张批量种的卡 + 查 `college`。
    要看的：35 提示在标题行下面、词典块照常在下面，四个按钮，「不可恢复」那句醒目；
    36 就地展开的确认框写明删几条；37 清完的结果 + 顶栏角标从 1000 变成 300；
    38 一张已掌握的都没有时，「清除已掌握的」**看得出是禁用的**（BACKLOG #62）+ 灰字说明。
  */
  {
    name: '35-cleanup-notice',
    run: async () => {
      await shootCleanup('35-cleanup-notice', { count: 1000, mastered: 150, at60: 10 }, async () => {})
    },
  },
  {
    name: '36-cleanup-confirm',
    run: async () => {
      await shootCleanup('36-cleanup-confirm', { count: 1000, mastered: 150, at60: 10 }, async (page) => {
        await page.getByTestId('vocab-cleanup-keep-recent').click()
        await page.getByTestId('vocab-cleanup-confirm').waitFor()
      })
    },
  },
  {
    name: '37-cleanup-done',
    run: async () => {
      await shootCleanup(
        '37-cleanup-done',
        { count: 1000, mastered: 150, at60: 10 },
        async (page) => {
          await page.getByTestId('vocab-cleanup-keep-recent').click()
          await page.getByTestId('vocab-cleanup-confirm-ok').click()
          await page.getByTestId('vocab-cleanup-done').waitFor()
          await page.locator('[data-testid="tab-due-count"]', { hasText: /^300$/ }).waitFor()
        },
        true,
      )
    },
  },
  {
    name: '38-cleanup-mastered-none',
    run: async () => {
      await shootCleanup('38-cleanup-mastered-none', { count: 1000, at60: 5 }, async (page) => {
        await page.getByTestId('vocab-cleanup-mastered-none').waitFor()
      })
    },
  },
  /*
    39~43 打卡（v2.1-M6-2 §9.5）。
    要看的：39 1100 宽、顶栏内容撑到最宽时 tabs 偏离正中多少（终端里打了 px），按钮有没有挤、字有没有换行；
    40 1440 平时的样子；41 颜色五档、格子里的短写法（「1时4分」顺不顺眼）、图例、今天那格的描边；
    42 计时中今天那格在走；43 空态那句话。
  */
  {
    name: '39-checkin-topbar-1100',
    run: async () => {
      await shootCheckin('39-checkin-topbar-1100', 1100, 'topbar', async (page) => {
        // 撑到最宽：先清掉种子的学习记录，再写今天 10:05:30、目标 45 分钟（已达成）、1,200 条到期复习
        await page.evaluate(() => window.api.studyClearAll())
        await page.evaluate(() => window.api.setStudyGoal(45 * 60_000))
        await page.evaluate(() => {
          const d = new Date()
          const p = (n: number) => String(n).padStart(2, '0')
          return window.api.addStudy([
            { day: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, ms: 10 * 3_600_000 + 5 * 60_000 + 30_000 },
          ])
        })
        const db = new Database(join(USER_DATA, 'shadow.db'))
        try {
          insertBulkVocab(db, { count: 1200 })
        } finally {
          db.close()
        }
        await page.reload()
        await page.locator('[data-testid="study-elapsed"]', { hasText: '10:05:30' }).waitFor()
        await page.locator('[data-testid="tab-due-count"]', { hasText: /^1200$/ }).waitFor()
        await page.getByTestId('settings-open').click()
        await page.getByTestId('checkin-open').click()
        await page.locator('[data-testid="checkin-open"][data-open="true"]').waitFor()
        await page.locator('[data-testid="settings-open"][data-open="true"]').waitFor()
      })
    },
  },
  {
    name: '40-checkin-topbar-1440',
    run: async () => {
      await shootCheckin('40-checkin-topbar-1440', 1440, 'topbar', async () => {})
    },
  },
  {
    name: '41-checkin-panel',
    run: async () => {
      await shootCheckin('41-checkin-panel', 1280, 'panel', async (page) => {
        await page.getByTestId('checkin-open').click()
      })
    },
  },
  {
    name: '42-checkin-panel-running',
    run: async () => {
      await shootCheckin('42-checkin-panel-running', 1280, 'panel', async (page) => {
        await page.getByTestId('study-toggle').click()
        await page.getByTestId('checkin-open').click()
        // 走过 23:05，今天那格的 data-ms 比种子多出 5 秒以上——证明截到的是"在走"的那一格
        await page.locator('[data-testid="study-elapsed"]', { hasText: '23:05' }).waitFor({ timeout: 10_000 })
        await page.waitForFunction(() => {
          const cells = document.querySelectorAll('[data-testid="checkin-cell"]')
          return Number(cells[cells.length - 1]?.getAttribute('data-ms')) >= 23 * 60_000 + 5_000
        })
      })
    },
  },
  {
    name: '43-checkin-empty',
    run: async () => {
      await shootCheckin('43-checkin-empty', 1280, 'panel', async (page) => {
        await page.evaluate(() => window.api.studyClearAll())
        await page.reload()
        await page.locator('[data-testid="study-elapsed"]', { hasText: '0:00' }).waitFor()
        await page.getByTestId('checkin-open').click()
        await page.getByTestId('checkin-empty').waitFor()
      })
    },
  },
  /*
    44~47 清零（v2.1-M6-3 §9.5）。43 也在 M6-3 重截（空态下面多了禁用的「清零」和灰字）。
    要看的：44 确认框文案（决定 D）、「清零」在底部够不够低调、「取消」上的焦点框；45 计时中多一行；
    46 清完：空态 + 「已清除 X 天、共 Y。」、按钮禁用但没有灰字；47 本来就没有记录：禁用 + 灰字。
  */
  {
    name: '44-checkin-confirm',
    run: async () => {
      await shootCheckin('44-checkin-confirm', 1280, 'panel', async (page) => {
        await page.getByTestId('checkin-open').click()
        await page.locator('[data-testid="checkin-panel"][data-status="ready"]').waitFor()
        await page.getByTestId('checkin-clear').click()
        await page.getByTestId('checkin-confirm').waitFor()
      })
    },
  },
  {
    name: '45-checkin-confirm-running',
    run: async () => {
      await shootCheckin('45-checkin-confirm-running', 1280, 'panel', async (page) => {
        await page.getByTestId('study-toggle').click()
        await page.locator('[data-testid="study-timer"][data-running="true"]').waitFor()
        await page.getByTestId('checkin-open').click()
        await page.locator('[data-testid="checkin-panel"][data-status="ready"]').waitFor()
        await page.getByTestId('checkin-clear').click()
        await page.getByTestId('checkin-confirm-running').waitFor()
      })
    },
  },
  {
    name: '46-checkin-cleared',
    run: async () => {
      await shootCheckin('46-checkin-cleared', 1280, 'panel', async (page) => {
        await page.getByTestId('checkin-open').click()
        await page.locator('[data-testid="checkin-panel"][data-status="ready"]').waitFor()
        await page.getByTestId('checkin-clear').click()
        await page.getByTestId('checkin-confirm-ok').click()
        await page.getByTestId('checkin-cleared').waitFor()
        await page.getByTestId('checkin-empty').waitFor()
      })
    },
  },
  {
    name: '47-checkin-none-disabled',
    run: async () => {
      await shootCheckin('47-checkin-none-disabled', 1280, 'panel', async (page) => {
        await page.evaluate(() => window.api.studyClearAll())
        await page.reload()
        await page.locator('[data-testid="study-elapsed"]', { hasText: '0:00' }).waitFor()
        await page.getByTestId('checkin-open').click()
        await page.getByTestId('checkin-clear-none').waitFor()
      })
    },
  },
  /*
    48~51 确认框的默认焦点看得出来（v2.1-M7-5c，BACKLOG #76）。四张都是**鼠标**点开的——
    这正是 :focus-visible 不亮、改成 :focus 才画得出框的那条路。
    要看的：「取消」上有一圈蓝框、一眼看得出回车会按到它；「确认清除 / 确认删除 / 删除」**没有**比「取消」更醒目。
    48 / 49 和 44 / 36 同一步操作、同一个裁切，可以对着看前后；44 / 36 不重截（M7-5c 之前的样子留作对照）。
  */
  {
    name: '48-checkin-confirm-focus',
    run: async () => {
      await shootCheckin('48-checkin-confirm-focus', 1280, 'panel', async (page) => {
        await page.getByTestId('checkin-open').click()
        await page.locator('[data-testid="checkin-panel"][data-status="ready"]').waitFor()
        await page.getByTestId('checkin-clear').click()
        await page.getByTestId('checkin-confirm').waitFor()
        await page.locator('[data-testid="checkin-confirm-cancel"]:focus').waitFor()
      })
    },
  },
  {
    name: '49-cleanup-confirm-focus',
    run: async () => {
      await shootCleanup('49-cleanup-confirm-focus', { count: 1000, mastered: 150, at60: 10 }, async (page) => {
        await page.getByTestId('vocab-cleanup-keep-recent').click()
        await page.getByTestId('vocab-cleanup-confirm').waitFor()
        await page.locator('[data-testid="vocab-cleanup-confirm-cancel"]:focus').waitFor()
      })
    },
  },
  {
    name: '50-library-confirm-focus',
    run: async () => {
      seed()
      const { app, page } = await launch()
      try {
        await page.setViewportSize({ width: 1280, height: 900 })
        await loadTranscript(page)
        await page.locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]').getByTestId('library-check').click()
        await page.getByTestId('library-remove').click()
        await page.locator('[data-testid="library-confirm-cancel"]:focus').waitFor()
        mkdirSync(OUT, { recursive: true })
        const path = join(OUT, '50-library-confirm-focus.png')
        await page.getByTestId('library-confirm').screenshot({ path })
        console.log('  ✓', path)
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '51-record-cleanup-focus',
    run: async () => {
      seed()
      // 500MB 默认档 → 20KB：存一句 21,000 字节的"录音"就到顶（字节内容不重要，同 e2e recording.spec 的 blob）
      const { app, page } = await launch({ recordMaxBytes: '4096,20480,40960,0' })
      try {
        await page.setViewportSize({ width: 1280, height: 900 })
        await loadTranscript(page)
        const res = await page.evaluate(async () => {
          const input = {
            videoId: 'UF8uR6Z6KLc',
            unitIndex: 0,
            durationMs: 1700,
            startMs: 1000,
            endMs: 3000,
            text: 'hello there',
            segSig: 'v6:500',
            bytes: new Uint8Array(21_000).fill(7),
          }
          return window.api.saveRecording(input as unknown as Parameters<typeof window.api.saveRecording>[0])
        })
        if (!res.ok) throw new Error(`种录音失败：${JSON.stringify(res)}`)
        await page.getByTestId('settings-open').click()
        const enabled = page.getByTestId('record-enabled')
        if ((await enabled.getAttribute('data-on')) !== 'true') await enabled.click()
        await page.locator('[data-testid="record-enabled"][data-on="true"]').waitFor()
        await page.getByTestId('settings-close').click()
        await page.getByTestId('shadow-toggle').click()
        await page.getByTestId('record-limit-clean').click()
        await page.locator('[data-testid="record-cleanup-cancel"]:focus').waitFor()
        mkdirSync(OUT, { recursive: true })
        const path = join(OUT, '51-record-cleanup-focus.png')
        await page.getByTestId('record-cleanup').screenshot({ path })
        console.log('  ✓', path)
      } finally {
        await app.close()
      }
    },
  },
  {
    /** v2.1-M7-5e：单词卡片上的朗读按钮——只剩系统朗读，不再标「系统朗读 / 真人发音」 */
    name: '52-speak-word-system-only',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'college')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('speak').waitFor()
        await shootCard(page, '52-speak-word-system-only')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** v2.1-M7-5e：整句卡片上的朗读按钮 */
    name: '53-speak-sentence-system-only',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await selectText(page, 'I never graduated from college.')
        await page.getByTestId('lookup-trigger').click()
        await page.getByTestId('speak').waitFor()
        await shootCard(page, '53-speak-sentence-system-only')
      } finally {
        await app.close()
      }
    },
  },
  {
    /** v2.1-M7-5e：设置页「发音」一节——没有开关，只有一句说明（+ 没有英语语音时的提示） */
    name: '54-audio-settings-no-toggle',
    run: async () => {
      const { app, page } = await launch()
      try {
        await loadTranscript(page)
        await page.getByTestId('settings-open').click()
        await page.getByTestId('audio-settings').waitFor()
        mkdirSync(OUT, { recursive: true })
        const path = join(OUT, '54-audio-settings-no-toggle.png')
        await page.locator('[data-testid="audio-settings"]').screenshot({ path })
        console.log('  ✓', path)
      } finally {
        await app.close()
      }
    },
  },
  {
    name: '10-selfcheck-no-dict',
    run: async () => {
      const { app, page } = await launch({ dictPath: '/nowhere-at-all/dict.db' })
      try {
        await loadTranscript(page)
        await page.locator('[data-testid="check-dict"][data-ok="false"]').waitFor()
        mkdirSync(OUT, { recursive: true })
        await page.locator('.selfcheck').screenshot({ path: join(OUT, '10-selfcheck-no-dict.png') })
        console.log('  ✓', join(OUT, '10-selfcheck-no-dict.png'))
      } finally {
        await app.close()
      }
    },
  },
]

seed()
console.log(`截图输出到 ${OUT}\n`)
for (const s of shots) {
  if (!want(s.name)) continue
  console.log(s.name)
  await s.run()
}
console.log('\n完成。')
