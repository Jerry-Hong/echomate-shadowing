import { DEFAULT_SHADOW_CONFIG, SEG_RULE_VERSION, SHADOW_LIMITS } from '@shared/shadow-config'
import { DEFAULT_VAD_CONFIG, VAD_LIMITS } from '@shared/vad-config'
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
   * 自动跟读（v1-M5）。这一组只验**配置这条链路**：
   * 界面 → shadow:setConfig → settings 表 → 读回来。
   *
   * 麦克风和模型不在这里——设置页里打开开关时跟读模式还没开，
   * 引擎不会建（见 store 的 ensureEngine），所以这一组离线、确定性。
   * 真机那条由 `npm run e2e:dev` 和人工 review 覆盖。
   */
  test.describe('自动跟读设置', () => {
    test('默认关，而且设置页一打开不会往库里写 VAD 的键', async ({ window, userDataDir }) => {
      await window.getByTestId('settings-open').click()
      const panel = window.getByTestId('vad-settings')
      await expect(panel).toBeVisible()

      // 默认关：老库升级、新装用户都不该莫名其妙开始要麦克风权限
      await expect(panel).toHaveAttribute('data-enabled', 'false')
      await expect(panel).toHaveAttribute('data-silence-ms', String(DEFAULT_VAD_CONFIG.silenceMs))
      await expect(panel).toHaveAttribute(
        'data-speech-timeout-ms',
        String(DEFAULT_VAD_CONFIG.speechTimeoutMs),
      )
      await expect(panel).toHaveAttribute('data-sensitivity', String(DEFAULT_VAD_CONFIG.sensitivity))

      const rows = readDb(userDataDir, (db) =>
        db.prepare("SELECT key FROM settings WHERE key LIKE 'shadow.%'").all(),
      )
      expect(rows).toEqual([])
    })

    test('打开开关只落 shadow.vad.* 四行，不碰断句参数', async ({ window, userDataDir }) => {
      await window.getByTestId('settings-open').click()
      await window.getByTestId('vad-enabled').click()
      await expect(window.getByTestId('vad-settings')).toHaveAttribute('data-enabled', 'true')

      const rows = readDb(userDataDir, (db) =>
        db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.%'").all(),
      ) as Array<{ key: string; value: string }>

      expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual({
        'shadow.vad.enabled': '1',
        'shadow.vad.silenceMs': String(DEFAULT_VAD_CONFIG.silenceMs),
        'shadow.vad.speechTimeoutMs': String(DEFAULT_VAD_CONFIG.speechTimeoutMs),
        'shadow.vad.sensitivity': String(DEFAULT_VAD_CONFIG.sensitivity),
      })
    })

    test('三个旋钮的上下限就是 shared 里那一份，拖完存得进去', async ({ window, userDataDir }) => {
      await window.getByTestId('settings-open').click()

      for (const key of ['silenceMs', 'speechTimeoutMs', 'sensitivity'] as const) {
        const slider = window.getByTestId(`vad-${key}`)
        await expect(slider).toHaveAttribute('min', String(VAD_LIMITS[key].min))
        await expect(slider).toHaveAttribute('max', String(VAD_LIMITS[key].max))
      }

      await window.getByTestId('vad-silenceMs').fill('1500')
      await window.getByTestId('vad-sensitivity').fill('80')
      await expect(window.getByTestId('vad-settings')).toHaveAttribute('data-silence-ms', '1500')
      await expect(window.getByTestId('vad-silenceMs-value')).toHaveText('1.5 秒')

      const rows = readDb(userDataDir, (db) =>
        db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.vad.%'").all(),
      ) as Array<{ key: string; value: string }>
      const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]))

      expect(stored['shadow.vad.silenceMs']).toBe('1500')
      expect(stored['shadow.vad.sensitivity']).toBe('80')
      // 只改了两个旋钮，总开关不该被带着一起翻
      expect(stored['shadow.vad.enabled']).toBe('0')
    })

    test('关掉设置页再打开，读回的是存过的值', async ({ window }) => {
      await window.getByTestId('settings-open').click()
      await window.getByTestId('vad-enabled').click()
      await window.getByTestId('vad-speechTimeoutMs').fill('15000')
      await window.getByTestId('settings-close').click()

      await window.getByTestId('settings-open').click()
      await expect(window.getByTestId('vad-settings')).toHaveAttribute('data-enabled', 'true')
      await expect(window.getByTestId('vad-settings')).toHaveAttribute(
        'data-speech-timeout-ms',
        '15000',
      )
    })

    test('「恢复默认」只还原三个旋钮，不动总开关', async ({ window }) => {
      await window.getByTestId('settings-open').click()
      await expect(window.getByTestId('vad-reset')).toBeDisabled()

      await window.getByTestId('vad-enabled').click()
      // 开关不算"改过参数"，「恢复默认」不该因此亮起来
      await expect(window.getByTestId('vad-reset')).toBeDisabled()

      await window.getByTestId('vad-silenceMs').fill('2000')
      await expect(window.getByTestId('vad-reset')).toBeEnabled()
      await window.getByTestId('vad-reset').click()

      await expect(window.getByTestId('vad-settings')).toHaveAttribute(
        'data-silence-ms',
        String(DEFAULT_VAD_CONFIG.silenceMs),
      )
      await expect(window.getByTestId('vad-settings')).toHaveAttribute('data-enabled', 'true')
    })

    /** M4 那个「VAD 冒烟（临时）」区块已经删掉，正式界面上不该再有它 */
    test('M4 的临时冒烟区块不在了', async ({ window }) => {
      await window.getByTestId('settings-open').click()
      await expect(window.getByTestId('vad-spike')).toHaveCount(0)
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
