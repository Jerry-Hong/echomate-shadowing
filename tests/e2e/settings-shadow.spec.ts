import { DEFAULT_SHADOW_CONFIG, SEG_RULE_VERSION, SHADOW_LIMITS } from '@shared/shadow-config'
import { expect, loadVideo, positionMs, readDb, shoot, test } from './fixtures'

/**
 * 设置页（v2.2：独立页面，三组）和其中「长句从哪里切开」那一行。
 *
 * 断句只剩 **断句停顿（pauseMs）** 一个旋钮——它是 **R3 的门槛**：
 * 多大的静音才算得上一个停顿。界面上叫「长句从哪里切开」。
 *
 * 各行自己的业务（AI 服务的 key、关于我、AI 解词记录、录音占用、复习节奏、每日目标）
 * 在各自的 spec 里；这里验的是页面本身的结构，以及断句这一行。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(page: import('@playwright/test').Page) {
  await loadVideo(page, URL)
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

/**
 * 在设置页点「重新断句」，再回跟读页等字幕重新就绪。
 * 设置是独立页面，跟读页那时是隐藏的——字幕要回去才看得见。
 */
async function applyAndReturn(page: import('@playwright/test').Page) {
  await page.getByTestId('shadow-apply').click()
  await page.getByTestId('settings-close').click()
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

const unitCount = (page: import('@playwright/test').Page) => page.getByTestId('sentence').count()

test.describe('长句从哪里切开（断句停顿）', () => {
  test('默认值来自 shared，而且设置页一打开不会往库里写东西', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    const panel = window.getByTestId('shadow-settings')
    await expect(panel).toBeVisible()
    await expect(panel).toHaveAttribute('data-pause-ms', String(DEFAULT_SHADOW_CONFIG.pauseMs))

    /**
     * 只读、不写。挂载就写的话，"用户从没碰过这个旋钮"和
     * "用户手动选了默认值"就再也分不出来了。
     */
    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all(),
    )
    expect(rows).toEqual([])

    // 没加载视频时「重新断句」在、但点不了（没有可重切的东西），默认值下也没有「恢复默认」
    await expect(window.getByTestId('shadow-apply')).toBeDisabled()
    await expect(window.getByTestId('shadow-reset')).toHaveCount(0)
    await shoot(window, 'settings-shadow')
  })

  test('拖动滑块存进库里，读数跟着变', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()

    await window.getByTestId('shadow-pauseMs').fill('900')
    // 读数按秒写（设计稿是「0.5 秒」这种写法）
    await expect(window.getByTestId('shadow-pauseMs-value')).toHaveText('0.9 秒')
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute('data-pause-ms', '900')

    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.%'").all(),
    ) as Array<{ key: string; value: string }>
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({
      'shadow.pauseMs': '900',
    })
  })

  test('滑块的上下限就是 shared 里那一份', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const slider = window.getByTestId('shadow-pauseMs')
    await expect(slider).toHaveAttribute('min', String(SHADOW_LIMITS.pauseMs.min))
    await expect(slider).toHaveAttribute('max', String(SHADOW_LIMITS.pauseMs.max))
  })

  test('关掉设置页再打开，读回的是存过的值而不是默认值', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill('1200')
    await window.getByTestId('settings-close').click()

    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('shadow-settings')).toHaveAttribute('data-pause-ms', '1200')
    await expect(window.getByTestId('shadow-pauseMs')).toHaveValue('1200')
  })

  /**
   * pauseMs 只影响 **R3**（长片段从哪儿切开）。
   * 补过标点的文本里 R1/R2 已经把句子切得够短，R3 基本用不上，
   * 所以要验"这个旋钮真的有用"必须走**无标点**那条路——
   * 那时整段文本全靠 R3 的停顿来切。
   */
  test.describe('调 pauseMs 会改变断句（无标点文本）', () => {
    test.use({ punctuate: false })

    test('门槛调高 → 切点变少，单元变长', async ({ window }) => {
      await open(window)
      const before = await unitCount(window)

      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-pauseMs').fill(String(SHADOW_LIMITS.pauseMs.max))
      await applyAndReturn(window)

      await expect.poll(() => unitCount(window)).toBeLessThan(before)
    })

    test('恢复默认把值还原，并且当场切回原来的断句', async ({ window }) => {
      await open(window)
      const original = await unitCount(window)

      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-pauseMs').fill(String(SHADOW_LIMITS.pauseMs.max))
      await applyAndReturn(window)
      await expect.poll(() => unitCount(window)).toBeLessThan(original)

      // 改过之后才有「恢复默认」；点完值回去了，它也跟着消失
      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-reset').click()
      await expect(window.getByTestId('shadow-settings')).toHaveAttribute(
        'data-pause-ms',
        String(DEFAULT_SHADOW_CONFIG.pauseMs),
      )
      await expect(window.getByTestId('shadow-reset')).toHaveCount(0)

      await applyAndReturn(window)
      await expect.poll(() => unitCount(window)).toBe(original)
    })
  })

  test('抓完字幕时，断句规则的指纹跟着落库', async ({ window, userDataDir }) => {
    await open(window)

    const row = readDb(userDataDir, (db) =>
      db.prepare('SELECT segment_sig FROM videos').get(),
    ) as { segment_sig: string | null }

    expect(row.segment_sig).toBe(`${SEG_RULE_VERSION}:${DEFAULT_SHADOW_CONFIG.pauseMs}`)
  })

  test('改完参数重新加载，库里的指纹和单元一起更新', async ({ window, userDataDir }) => {
    await open(window)

    await window.getByTestId('settings-open').click()
    await window.getByTestId('shadow-pauseMs').fill('900')
    await applyAndReturn(window)

    const { sig, units } = readDb(userDataDir, (db) => ({
      sig: (db.prepare('SELECT segment_sig FROM videos').get() as { segment_sig: string })
        .segment_sig,
      units: (
        db.prepare('SELECT text FROM shadow_units ORDER BY idx').all() as Array<{ text: string }>
      ).map((r) => r.text),
    }))

    expect(sig).toBe(`${SEG_RULE_VERSION}:900`)

    // 单元真的被重写过一遍——库里那份和界面上显示的逐句一致
    const onScreen = await window.getByTestId('sentence').allInnerTexts()
    expect(units).toEqual(onScreen.map((t) => t.trim()))
  })
})

// ---------------------------------------------------------------------------
// 页面本身（v2.2，对照 Settings.dc.html）
// ---------------------------------------------------------------------------

test.describe('设置页是独立页面', () => {
  /**
   * 原来设置是叠在播放页上方的面板，把播放页往下推。现在整页显示。
   * ⚠️ 但跟读页**必须保持挂载**：条件渲染会走 unmount → 播放器被销毁，
   * "去设置里看一眼再回来"等于从头开始。
   */
  test('进设置时跟读页隐藏但不卸载：播放器还在，回来接着播', async ({ window }) => {
    await open(window)
    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
    await expect.poll(() => positionMs(window)).toBeGreaterThan(500)

    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('settings-panel')).toBeVisible()
    await expect(window.getByTestId('settings-open')).toHaveAttribute('data-open', 'true')

    // 整页只有设置：跟读页的东西一样都看不见
    await expect(window.getByTestId('url-input')).toBeHidden()
    await expect(window.getByTestId('transcript')).toBeHidden()
    // …但它还在 DOM 里，播放器没有被销毁，位置还在往前走
    await expect(window.getByTestId('transcript')).toHaveCount(1)
    await expect(window.getByTestId('transcript')).toHaveAttribute('data-status', 'ready')
    const during = await positionMs(window)
    await expect.poll(() => positionMs(window)).toBeGreaterThan(during)

    await window.getByTestId('settings-close').click()
    await expect(window.getByTestId('settings-panel')).toHaveCount(0)
    await expect(window.getByTestId('transcript')).toBeVisible()
    await expect(window.locator('[data-testid="player-status"][data-status="playing"]')).toBeVisible()
    expect(await positionMs(window), '从设置回来之后播放位置被重置了').toBeGreaterThan(during)
  })

  test('「返回跟读」、导航、报头都能离开设置页', async ({ window }) => {
    const panel = window.getByTestId('settings-panel')

    // ① 「返回跟读」：文字链接样式的按钮，在页面最上面
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('settings-close')).toHaveText('返回跟读')
    await window.getByTestId('settings-close').click()
    await expect(panel).toHaveCount(0)
    await expect(window.getByTestId('tabs')).toHaveAttribute('data-active', 'play')

    // ② 从生词本进设置，「返回跟读」回的是跟读页（不是来的那一页）
    await window.getByTestId('tab-vocab').click()
    await window.getByTestId('settings-open').click()
    await expect(panel).toBeVisible()
    await expect(window.getByTestId('vocab-page')).toHaveCount(0)
    // 在设置页时导航里没有哪一页是"当前页"
    for (const id of ['tab-play', 'tab-vocab', 'tab-review'])
      await expect(window.getByTestId(id)).toHaveAttribute('data-active', 'false')
    await window.getByTestId('settings-close').click()
    await expect(window.getByTestId('tab-play')).toHaveAttribute('data-active', 'true')
    await expect(window.getByTestId('url-input')).toBeVisible()

    // ③ 点导航直接去那一页
    await window.getByTestId('settings-open').click()
    await window.getByTestId('tab-vocab').click()
    await expect(panel).toHaveCount(0)
    await expect(window.getByTestId('vocab-page')).toBeVisible()

    // ④ 点报头回跟读页
    await window.getByTestId('settings-open').click()
    await window.getByTestId('app-brand').click()
    await expect(panel).toHaveCount(0)
    await expect(window.getByTestId('url-input')).toBeVisible()

    // ⑤ 已经在设置页时再点「设置」：还在设置页（它是链接，不是开关）
    await window.getByTestId('settings-open').click()
    await window.getByTestId('settings-open').click()
    await expect(panel).toBeVisible()
  })

  test('大标题 + 三组，每组的行和设计稿一致', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const page = window.getByTestId('settings-panel')
    await expect(page.locator('h1')).toHaveText('设置')

    const sections = await page.locator('.settings-section').evaluateAll((els) =>
      els.map((el) => ({
        title: el.querySelector('h2')?.textContent,
        rows: [...el.querySelectorAll('.setting-title')].map((t) => t.textContent),
      })),
    )
    expect(sections).toEqual([
      { title: '跟读', rows: ['录音最多占用', '长句从哪里切开'] },
      // 「AI 解词记录」是设计稿之外保留的功能
      { title: '查词与 AI', rows: ['AI 服务', '关于我', 'AI 解词记录', '朗读语音'] },
      // 「每天最多复习」同上
      { title: '复习与目标', rows: ['复习节奏', '每天最多复习', '每日目标', '达成目标时响一声'] },
    ])

    // 每一行都有一句说明
    const rows = page.locator('.setting-row')
    const n = await rows.count()
    for (let i = 0; i < n; i++) await expect(rows.nth(i).locator('.setting-desc')).not.toBeEmpty()

    // 每组上面一条 2px 的墨线
    const border = await page
      .locator('.settings-section')
      .first()
      .evaluate((el) => {
        const s = getComputedStyle(el)
        return `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`
      })
    expect(border).toBe('2px solid rgb(18, 18, 18)')
  })

  /** v2.2 取消了自动跟读；录音改成跟读时手动开始和结束，不再有全局开关 */
  test('没有「自动跟读」那一组，也没有录音开关', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const page = window.getByTestId('settings-panel')
    await expect(page).toBeVisible()
    await expect(window.getByTestId('vad-settings')).toHaveCount(0)
    await expect(window.getByTestId('vad-enabled')).toHaveCount(0)
    await expect(window.getByTestId('record-enabled')).toHaveCount(0)
    await expect(page).not.toContainText('自动跟读')
    // 录音的上限和清理还在
    await expect(window.getByTestId('record-max-options')).toBeVisible()
    await expect(window.getByTestId('record-clear')).toHaveText('清理全部录音')
  })

  /**
   * 组件规范：多选一一律分段选择，开和关一律滑动开关，主要按钮每屏最多一个。
   * 量的是角色和计算样式——className 对了而长相不对，用户看到的还是错的。
   */
  test('控件种类：多选一是分段选择，开关是滑动开关，实色主按钮只有「保存」一个', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const page = window.getByTestId('settings-panel')

    // 四组分段选择，选中项墨色实底白字
    for (const [label, selected] of [
      ['录音最多占用', '500 MB'],
      ['服务商', 'OpenAI 兼容'],
      ['复习节奏', '按记忆曲线'],
      ['每日目标', '不设'],
    ] as const) {
      const group = page.getByRole('group', { name: label })
      await expect(group, `「${label}」不是分段选择`).toBeVisible()
      const on = group.locator('button[aria-pressed="true"]')
      await expect(on).toHaveCount(1)
      await expect(on).toHaveText(selected)
      expect(await on.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(18, 18, 18)')
      expect(await on.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(255, 255, 255)')
    }
    await expect(page.locator('input[type="radio"], input[type="checkbox"]')).toHaveCount(0)

    // 滑动开关：轨道 44×26，开了之后圆点滑到右边
    const sw = window.getByTestId('study-beep')
    await expect(sw).toHaveAttribute('role', 'switch')
    const box = (await sw.boundingBox())!
    expect([Math.round(box.width), Math.round(box.height)]).toEqual([44, 26])
    const knobLeft = () => sw.locator('.slide-switch-knob').evaluate((el) => Math.round(el.getBoundingClientRect().left))
    await expect.poll(async () => (await knobLeft()) - Math.round(box.x)).toBe(3)
    await sw.click()
    await expect(sw).toHaveAttribute('aria-checked', 'true')
    await expect.poll(async () => (await knobLeft()) - Math.round(box.x)).toBe(21)

    // 把能出现的按钮都摆出来，再数实色底的：只有 AI 服务的「保存」
    await window.getByTestId('about-me-edit').click()
    const solid = await page.locator('button').evaluateAll((els) =>
      els
        .filter((el) => !el.classList.contains('seg-btn') && el.getAttribute('role') !== 'switch')
        .filter((el) => getComputedStyle(el).backgroundColor === 'rgb(18, 18, 18)')
        .map((el) => el.getAttribute('data-testid')),
    )
    expect(solid).toEqual(['settings-save'])
  })

  test('每一行的标题左对齐，控件不超出页面的右边', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    const geo = await window.getByTestId('settings-panel').evaluate((page) => {
      const pad = parseFloat(getComputedStyle(page).paddingRight)
      const right = page.getBoundingClientRect().right - pad
      return {
        lefts: [...page.querySelectorAll('.setting-title, .settings-section h2')].map((el) =>
          Math.round(el.getBoundingClientRect().left),
        ),
        overflow: [...page.querySelectorAll('.setting-row > *')]
          .filter((el) => el.getBoundingClientRect().right > right + 0.5)
          .map((el) => el.getAttribute('data-testid') ?? el.className),
      }
    })
    expect(new Set(geo.lefts).size, `标题的左边界不齐：${geo.lefts.join(', ')}`).toBe(1)
    expect(geo.overflow, '这些控件伸出了页面右边').toEqual([])
  })

  /** 最小窗口 1100×750 下设置页可用：不出横向滚动，纵向能滚到最后一行 */
  test('最小窗口下设置页不横向溢出，能滚到最后一行', async ({ window, app }) => {
    const [w, h] = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      const [mw, mh] = win.getMinimumSize()
      win.setSize(mw, mh)
      return [mw, mh]
    })
    await expect.poll(() => window.evaluate(() => globalThis.window.innerWidth)).toBe(w)
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('settings-panel')).toBeVisible()

    const overflow = await window.evaluate(() => ({
      doc: document.documentElement.scrollWidth - globalThis.window.innerWidth,
      body: (() => {
        const el = document.querySelector('[data-testid="app-body"]')!
        return el.scrollWidth - el.clientWidth
      })(),
    }))
    expect(overflow.doc, `${w}×${h} 下整页出现了横向滚动`).toBeLessThanOrEqual(1)
    expect(overflow.body, `${w}×${h} 下设置页出现了横向滚动`).toBeLessThanOrEqual(1)

    const last = window.getByTestId('study-beep')
    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport()
    // 顶栏钉在上面，没有跟着滚走
    expect((await window.getByTestId('topbar').boundingBox())!.y).toBe(0)
    await shoot(window, 'settings-min-window')
  })

  test('设置页的样子（留档截图）', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('settings-panel')).toBeVisible()
    await shoot(window, 'settings-page-top')
    await window.getByTestId('study-beep').scrollIntoViewIfNeeded()
    await shoot(window, 'settings-page-bottom')
  })
})

/** 朗读语音那一行：把用的是哪个系统语音说出来；没有英语语音时如实报告 */
test('朗读语音：有英语语音时显示语音名，没有时说没有', async ({ window }) => {
  await window.getByTestId('settings-open').click()
  const row = window.getByTestId('audio-settings')
  await expect(row).toContainText('用系统自带的英语语音。')
  await expect(row).not.toHaveAttribute('data-voice', 'loading')

  if ((await row.getAttribute('data-voice')) === 'ready') {
    await expect(window.getByTestId('voice-sample')).not.toBeEmpty()
    await expect(window.getByTestId('no-english-voice')).toHaveCount(0)
  } else {
    await expect(window.getByTestId('no-english-voice')).toContainText('没有英语朗读语音')
    await expect(window.getByTestId('voice-sample')).toHaveCount(0)
  }
})
