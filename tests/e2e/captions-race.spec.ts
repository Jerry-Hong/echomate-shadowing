import { readFileSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { expect, readDb, test } from './fixtures'

/**
 * 字幕串台 + 加载中重复抓取（v2.1-M7-5b，BACKLOG #77）。
 *
 * ## 起因
 *
 * M7-7 真机：第一次用要先下 37MB 的 yt-dlp，vlog 的字幕还在路上时 Xixi 贴了胡椒视频，
 * 截图里播放器放着胡椒、字幕栏却是 vlog 的 140 句。原因是字幕 store 在 await 回来之后
 * **不看这还是不是当前视频**，晚到的结果直接盖上去（2.0 就有）。
 * 同一次里 Xixi 还点了两次「加载」，vlog 被抓了两遍（库里自增 id 的空洞正好是 217 行 / 140 句）。
 *
 * ## 怎么造出赛跑
 *
 * 替身默认瞬间返回，赛跑根本不会发生。`fixtureDelay` 让 A 晚回来；每条用例都有一个
 * **哨兵**断言「B 就绪时 A 还没进视频库」——证明 A 当时真的还在路上，否则这组用例是空验。
 *
 * ## 怎么分辨「显示的是谁的字幕」
 *
 * 替身给每个视频的字幕内容**完全一样**，界面上看不出串没串。所以断言读字幕区的
 * `data-video-id`——它取自**返回结果**，不是请求时的链接（见 store/captions 的 videoId）。
 *
 * ## 这里**不管**的一条
 *
 * 「A 加载中在视频库删掉 A → 回到等待链接」在界面上**造不出来**：视频要抓完才进库，
 * 第一次加载时 A 根本不在列表里。`reset()` 作废在途请求那一条由 store 单测 U3 管
 * （tests/unit/captions-store.test.ts）。
 */

const ID_A = 'UF8uR6Z6KLc'
const ID_B = 'NQSjGEYAbJE'
const URL_A = `https://www.youtube.com/watch?v=${ID_A}`
const URL_B = `https://www.youtube.com/watch?v=${ID_B}`

/** A 晚回来多久。B 不延迟，几百毫秒内就绪，留足余量给哨兵 */
const SLOW_MS = 2000

function item(page: Page, videoId: string): Locator {
  return page.locator(`[data-testid="library-item"][data-video-id="${videoId}"]`)
}

async function loadFromUrlBar(page: Page, url: string): Promise<void> {
  await page.getByTestId('url-input').fill(url)
  await page.getByTestId('load-button').click()
}

const transcript = (page: Page) => page.getByTestId('transcript')

/** 字幕区就绪、而且是这个视频的字幕；播放器也是它 */
async function expectShowing(page: Page, videoId: string): Promise<void> {
  await expect(transcript(page)).toHaveAttribute('data-status', 'ready')
  await expect(transcript(page)).toHaveAttribute('data-video-id', videoId)
  await expect(page.getByTestId('player-status')).toHaveAttribute('data-video-id', videoId)
  expect(await page.getByTestId('sentence').count()).toBeGreaterThan(0)
}

test.describe('字幕晚到不串台（BACKLOG #77）', () => {
  test.use({ fixtureDelay: `${ID_A}=${SLOW_MS}` })

  test('A 还在抓 → 贴新链接 B：B 的字幕不被晚到的 A 盖掉，A 照样进视频库', async ({
    window,
    userDataDir,
  }) => {
    await loadFromUrlBar(window, URL_A)
    await expect(transcript(window)).toHaveAttribute('data-status', 'loading')

    await loadFromUrlBar(window, URL_B)
    await expectShowing(window, ID_B)
    // 哨兵：B 就绪的这一刻 A 还在路上。不成立的话下面什么都没验到
    await expect(item(window, ID_A), 'A 在 B 之前就回来了，没有赛跑，这条是空验').toHaveCount(0)

    // A 回来的确定信号：它的 openVideo 抓完后会刷新视频库（PlayPage 的 openVideo）
    await expect(item(window, ID_A)).toBeVisible({ timeout: SLOW_MS + 8000 })

    await expectShowing(window, ID_B)
    // A 只是不显示，主进程照旧存库：下次从视频库点开直接读缓存
    const cues = readDb(
      userDataDir,
      (db) =>
        (
          db
            .prepare(
              'SELECT COUNT(*) n FROM cues c JOIN videos v ON v.id = c.video_id WHERE v.video_id = ?',
            )
            .get(ID_A) as { n: number }
        ).n,
    )
    expect(cues).toBeGreaterThan(0)
  })

  test('A 还在抓 → 从视频库打开已缓存的 B：B 立刻就绪，A 晚到也不盖掉它', async ({ window }) => {
    // 先让 B 进库（B 不延迟）
    await loadFromUrlBar(window, URL_B)
    await expectShowing(window, ID_B)

    await loadFromUrlBar(window, URL_A)
    await expect(transcript(window)).toHaveAttribute('data-status', 'loading')
    await expect(transcript(window)).toHaveAttribute('data-video-id', '')

    // 这是会**一直错着**的那种：B 读缓存几毫秒就好，A 之后才回来
    await item(window, ID_B).getByTestId('library-open').click()
    await expectShowing(window, ID_B)
    await expect(item(window, ID_A), 'A 在 B 之前就回来了，没有赛跑，这条是空验').toHaveCount(0)

    await expect(item(window, ID_A)).toBeVisible({ timeout: SLOW_MS + 8000 })
    await expectShowing(window, ID_B)
  })
})

test.describe('加载中重复点「加载」只抓一次（BACKLOG #77）', () => {
  test.use({ fixtureDelay: `${ID_A}=${SLOW_MS}`, fixtureFetchLog: true })

  test('加载中再点「加载」、再按回车：主进程只收到一次抓取', async ({ window, fetchLogPath }) => {
    await loadFromUrlBar(window, URL_A)
    await expect(transcript(window)).toHaveAttribute('data-status', 'loading')

    // 第二下：再点按钮；第三下：输入框里回车（同一个表单的另一条提交路径）
    await window.getByTestId('load-button').click()
    await window.getByTestId('url-input').press('Enter')

    await expectShowing(window, ID_A)

    // 替身在 fetch() 一进来就记一行：第二、三下要是发出去了，A 就绪之前一定已经记上
    const calls = readFileSync(fetchLogPath, 'utf8').trim().split('\n')
    expect(calls).toEqual([ID_A])
  })
})
