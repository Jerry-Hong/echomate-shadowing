import { DEFAULT_SHADOW_CONFIG, SEG_RULE_VERSION, SHADOW_LIMITS } from '@shared/shadow-config'
import { expect, loadVideo, readDb, shoot, test } from './fixtures'

/**
 * 设置页里的断句设置。
 *
 * v1 统一成 R1/R2/R3 之后，这一组只剩 **断句停顿（pauseMs）** 一个旋钮——
 * `maxWords` / `maxDurationMs` 连同"按词数硬切"一起删掉了。
 * pauseMs 现在的作用是 **R3 的门槛**：多大的静音才算得上一个停顿。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function open(page: import('@playwright/test').Page) {
  await loadVideo(page, URL)
  await page.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
}

const unitCount = (page: import('@playwright/test').Page) => page.getByTestId('sentence').count()

test.describe('跟读断句设置', () => {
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

    await expect(window.getByTestId('shadow-apply')).toHaveCount(0)
    await shoot(window, 'settings-shadow')
  })

  test('拖动滑块存进库里，读数跟着变', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()

    await window.getByTestId('shadow-pauseMs').fill('900')
    await expect(window.getByTestId('shadow-pauseMs-value')).toHaveText('900 ms')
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
      await window.getByTestId('shadow-apply').click()
      await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

      await expect.poll(() => unitCount(window)).toBeLessThan(before)
    })

    test('恢复默认把值还原，并且当场切回原来的断句', async ({ window }) => {
      await open(window)
      const original = await unitCount(window)

      await window.getByTestId('settings-open').click()
      await window.getByTestId('shadow-pauseMs').fill(String(SHADOW_LIMITS.pauseMs.max))
      await window.getByTestId('shadow-apply').click()
      await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
      await expect.poll(() => unitCount(window)).toBeLessThan(original)

      await window.getByTestId('shadow-reset').click()
      await expect(window.getByTestId('shadow-settings')).toHaveAttribute(
        'data-pause-ms',
        String(DEFAULT_SHADOW_CONFIG.pauseMs),
      )
      await expect(window.getByTestId('shadow-reset')).toBeDisabled()

      await window.getByTestId('shadow-apply').click()
      await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
      await expect.poll(() => unitCount(window)).toBe(original)
    })
  })

  /**
   * v2.2：整组「自动跟读」设置连同它背后的功能一起删掉了（录音改成按回车手动开始，
   * 不再有"听到你读完自动继续"）。设置页里不该再有它，也不该再有「跟读录音」的开关。
   */
  test('设置页里没有「自动跟读」那一组，也没有「跟读录音」的开关', async ({ window }) => {
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings')).toBeVisible()
    await expect(window.getByTestId('vad-settings')).toHaveCount(0)
    await expect(window.getByTestId('vad-enabled')).toHaveCount(0)
    await expect(window.getByTestId('record-enabled')).toHaveCount(0)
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
    await window.getByTestId('shadow-apply').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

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

/**
 * BACKLOG #47：设置页「跟读录音」那一组的左对齐。
 *
 * 两段说明文字顶在分组左边缘，而「已占用」「最多占用」那两行的内容
 * 被 `.row` 的 10px 内边距推进去了（那个类名还被自检条的小胶囊用着，
 * 这一组当初复用了它、只覆盖了 display 和 gap）。真机截图上一眼看得出。
 *
 * 量的是**左边界对齐**，不是"有没有写 padding: 0"——
 * 后者换一种写法就失效，而前者是用户真正看到的那件事。
 */
test('「跟读录音」那一组里，说明文字和控件行左对齐', async ({ window }) => {
  await window.getByTestId('settings-open').click()
  await expect(window.getByTestId('record-settings')).toBeVisible()

  const lefts = await window.evaluate(() => {
    const g = document.querySelector('[data-testid="record-settings"]')!
    const left = (el: Element | null) => (el ? Math.round(el.getBoundingClientRect().left) : -1)
    return {
      privacy: left(g.querySelector('[data-testid="record-privacy"]')),
      usageLabel: left(g.querySelector('[data-testid="record-usage"] .knob-label')),
      maxLabel: left(g.querySelector('[data-testid="record-max-options"] .knob-label')),
      lastHint: left([...g.querySelectorAll('p.hint')].at(-1) ?? null),
    }
  })

  expect(lefts.privacy).toBeGreaterThan(0)
  expect(lefts.usageLabel, '「已占用」没有和说明文字左对齐').toBe(lefts.privacy)
  expect(lefts.maxLabel, '「最多占用」没有和说明文字左对齐').toBe(lefts.privacy)
  expect(lefts.lastHint, '最后那段说明没有和上面对齐').toBe(lefts.privacy)
})
