import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CAPTIONS_FIXTURE, expect, readDb, test } from './fixtures'
import {
  buildV20Data,
  readKept,
  sha256,
  sortedDays,
  writeV20Library,
} from '../fixtures/v20-library'

/**
 * 升级清库的**接线**（v2.1-M5 §8.3 / §8.5）。
 *
 * 逻辑由 tests/unit/migrate-v21.test.ts 逐条验过；这里证的是单测证不了的那一段：
 * **应用启动时真的调了它**，而且是在真实启动顺序里（开库 → 清库 → 对录音 → 回填 search_text）。
 * M4 里"分开都对、接线断了全绿"应验了四次，所以这一条必须是 e2e。
 *
 * 全程在临时 userData 上（fixtures 的 mkdtemp），一次网络都不打（红线 ①②）。
 */

const ROOT = resolve(import.meta.dirname, '../..')
const MARKER = 'migration.v21.purged'

async function openVocab(page: Page) {
  await page.getByTestId('tab-vocab').click()
  await expect(page.locator('[data-testid="vocab-page"][data-status="ready"]')).toBeVisible()
}

async function openReview(page: Page) {
  await page.getByTestId('tab-review').click()
  await expect(page.locator('[data-testid="review-page"][data-status="ready"]')).toBeVisible()
}

test.describe('从 v2.0 旧库升级', () => {
  test.use({ seedV20Library: true })

  test('启动即清掉旧卡片和复习进度；学习时长、设置、录音、视频一个没少', async ({
    window,
    userDataDir,
  }) => {
    const data = buildV20Data()

    // ── 界面：生词本和复习页都是空的 ────────────────────────────
    await openVocab(window)
    await expect(window.getByTestId('vocab-empty')).toBeVisible()
    await expect(window.getByTestId('vocab-item')).toHaveCount(0)
    await expect(window.getByTestId('vocab-total')).toContainText('0')

    await openReview(window)
    await expect(window.getByTestId('review-done')).toContainText('生词本是空的')

    // ── 界面：今天的学习时长还在（种的是 23 分钟整） ─────────────
    await expect(window.getByTestId('study-elapsed')).toHaveText('23:00')

    // ── 库：逐项比对 ───────────────────────────────────────────
    const kept = readDb(userDataDir, (db) => readKept(db, userDataDir))
    expect(kept.vocabCount, '旧卡片没清掉').toBe(0)
    expect(kept.reviewCount, '复习进度没清掉').toBe(0)
    expect(kept.studyDays, 'study_days 少了或变了').toEqual(sortedDays(data))
    expect(kept.settings, 'settings 丢了键 / 改了值 / 多了别的键').toEqual({
      ...data.settings,
      [MARKER]: '1',
    })
    expect(kept.recordings, '录音索引变了').toEqual(data.recordings)
    expect(kept.recordingFiles, '录音文件不在了或内容变了').toEqual(data.recordingBytes.map(sha256))
    expect(kept.counts).toEqual(data.counts)
  })
})

/** 用同一个 userData 目录开一次应用（和 study.spec.ts 的 relaunch 同一个写法） */
function launch(userDataDir: string): Promise<ElectronApplication> {
  return _electron.launch({
    args: [ROOT],
    cwd: ROOT,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      SHADOW_FAKE_DICT: '1',
      SHADOW_FAKE_LLM: 'ok',
      SHADOW_NO_NETWORK: '1',
      NODE_ENV: 'test',
    },
  })
}

/**
 * **只清一次**，跨真实的两次启动验。
 *
 * 第一次启动清掉旧卡、写上标记；关掉之后往库里放一张 2.1 收藏的卡 + 复习进度；
 * 第二次启动这张卡必须还在——标记没写、或者启动时不看标记，它都会被当成旧卡清掉。
 * （单测里同样的断言是对着函数调两次；这里证的是"两次启动"这条真实路径。）
 */
test('再启动一次不会清第二次：升级之后收藏的卡和复习进度都在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-e2e-upgrade-'))
  try {
    writeV20Library(dir)

    const first = await launch(dir)
    try {
      const w = await first.firstWindow()
      await w.waitForLoadState('domcontentloaded')
      await openVocab(w)
      await expect(w.getByTestId('vocab-empty')).toBeVisible()
    } finally {
      await first.close()
    }

    // 两次启动之间：用户在 2.1 里收藏了一张（2.1 的形状：ai = null）
    const db = new Database(join(dir, 'shadow.db'))
    try {
      const card = {
        term: 'college',
        kind: 'word',
        context: 'I never graduated from college.',
        videoId: null,
        pronunciation: { ipa: null, audioUrl: null, source: null },
        senses: [],
        expressions: [],
        sentence: null,
        ai: null,
        explain: null,
        createdAt: 1_800_000_000_000,
      }
      const id = Number(
        db
          .prepare(
            `INSERT INTO vocab_items (term, kind, video_id, context, card_json, created_at, search_text)
             VALUES ('college', 'word', NULL, ?, ?, ?, 'college')`,
          )
          .run(card.context, JSON.stringify(card), card.createdAt).lastInsertRowid,
      )
      db.prepare(
        `INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at)
         VALUES (?, 2.6, 3, 2, 0, ?, ?)`,
      ).run(id, 1_900_000_000_000, 1_800_000_000_000)
    } finally {
      db.close()
    }

    const second = await launch(dir)
    try {
      const w = await second.firstWindow()
      await w.waitForLoadState('domcontentloaded')
      await openVocab(w)
      await expect(w.getByTestId('vocab-item')).toHaveCount(1)
      await expect(w.getByTestId('vocab-item').first()).toContainText('college')
    } finally {
      await second.close()
    }

    const state = readDb(dir, (d) =>
      d.prepare('SELECT interval_days, repetitions, due_at FROM review_state').all(),
    )
    expect(state).toEqual([{ interval_days: 3, repetitions: 2, due_at: 1_900_000_000_000 }])
    const marker = readDb(dir, (d) =>
      d.prepare('SELECT value FROM settings WHERE key = ?').get(MARKER),
    )
    expect(marker).toEqual({ value: '1' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
