import { join, resolve } from 'node:path'
import { expect, injectSpeech, test } from './fixtures'
import type { Page } from '@playwright/test'

const ROOT = resolve(import.meta.dirname, '../..')

/**
 * VAD 在 **Vite dev server** 下能不能起来（v1-M4 立的这一层，M5 接到真实路径上）。
 *
 *   npm run e2e:dev
 *
 * 这条用例的存在理由就是那个 bug：ort 的 `.mjs` 放在 `public/` 下时，
 * 构建产物一切正常，dev 下 Vite 拒绝 import、ort 报 `no available backend found`。
 * 只测构建产物永远抓不到。
 *
 * 只验**初始化**——麦克风拿得到、模型和 wasm 后端能加载。
 * "认不认得出人声"靠真人手测（见 §人工 review），
 * "认出来之后状态怎么走"由 tests/unit/shadow-vad.test.ts 拿假事件覆盖。
 *
 * M4 那版走的是设置页里的冒烟开关；那段临时代码 M5 已经删掉，
 * 这里改走**产品真实路径**：开跟读模式 → 开自动跟读 → 引擎就绪。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

/** 开到"自动跟读引擎就绪"为止 */
async function armAutoShadow(window: Page) {
  await window.getByTestId('url-input').fill(URL)
  await window.getByTestId('load-button').click()
  await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

  await window.getByTestId('shadow-toggle').click()
  await window.getByTestId('auto-shadow-toggle').click()

  // ready = 权限拿到了、模型下载并解析了、wasm 后端起来了
  await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
    timeout: 60_000,
  })
}

test.describe('VAD 在 dev server 下', () => {
  test('模型与 wasm 后端能初始化，不报 no available backend', async ({ window }) => {
    const errors: string[] = []
    window.on('console', (m) => {
      const t = m.text()
      if (/no available backend|Failed to load url|should not be imported|Refused to/i.test(t)) {
        errors.push(t)
      }
    })

    await armAutoShadow(window)

    // 降级提示出现 = 权限或初始化失败，这一层就是要把它变成红色
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
    expect(errors, `dev 下出现了资源加载/CSP 报错：\n${errors.join('\n')}`).toEqual([])
  })

  /**
   * 资源确实来自本地。`?url` 改写之后 ort 的两个文件在 dev 下
   * 由 Vite 从 node_modules 伺服，打包后在 assets/——两种模式都不该碰 CDN。
   */
  test('模型、worklet、wasm 全部来自本地，一个外部请求都没有', async ({ window }) => {
    const external: string[] = []
    const local: string[] = []
    window.on('request', (r) => {
      const u = r.url()
      if (/^(devtools|data:|blob:|chrome)/.test(u)) return
      if (/^http:\/\/(localhost|127\.0\.0\.1)/.test(u)) {
        if (/\.(onnx|wasm|mjs)$|worklet/.test(u)) local.push(u)
      } else {
        external.push(u)
      }
    })

    await armAutoShadow(window)

    // 这条是重点：一个外部请求都不许有
    expect(external, `出现了非本地请求（很可能退去了 CDN）：\n${external.join('\n')}`).toEqual([])

    /**
     * 模型与 wasm 都该在本地被请求到。
     *
     * ⚠️ 这里**不查 AudioWorklet 和 ort 的 .mjs**：
     * `audioWorklet.addModule()` 在 AudioWorklet 作用域里取文件，
     * ort 的 `.mjs` 也是模块内部 import，两者都不经过页面的 request 事件，
     * 断言它们只会得到一个必然失败的用例。
     * 它们能不能加载，由上一条用例兜着——进不了 ready 就说明没加载成功。
     */
    const joined = local.join('\n')
    expect(joined, '没看到 VAD 模型请求').toMatch(/silero_vad/)
    expect(joined, '没看到 ort 的 wasm 请求').toMatch(/ort-wasm-simd-threaded\.wasm/)
  })

  /**
   * 引擎就绪之后，真的会在"停在句末"时开始听、在"继续"之后停下来。
   *
   * 这条不验模型判得准不准（那要真人说话），只验**麦克风的开关跟着状态机走**——
   * 而这正是"播放时把视频自己的声音当成用户在说话"那类问题的源头。
   */
  test('停在句末才开始听，手动继续之后立刻不听了', async ({ window }) => {
    await armAutoShadow(window)

    const bar = window.locator('[data-testid="shadow-bar"]')
    // 刚开时视频在播，不该在听
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')

    // 从第一句开始播，再跳到它快结束的地方，等它自己停下来
    const first = window.getByTestId('sentence').first()
    const endMs = Number(await first.getAttribute('data-end-ms'))
    await first.click()

    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))

    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    await expect(window.getByTestId('auto-shadow-state')).toContainText('等你开口')

    // 手动继续：VAD 必须立刻交还控制权
    await window.getByTestId('shadow-continue').click()
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
  })

  /**
   * 回归点：**开了自动跟读、一次都还没开过麦就关掉**。
   *
   * `startOnLoad: false` 下 MicVAD 的 AudioContext / AudioWorklet 要到第一次
   * `start()` 才建，而它的 `destroy()` 会先取那几个实例、是 null 就直接抛。
   * 这条路径最普通不过（开了开关、还没读到句末就改主意），
   * 炸了也只表现为控制台里一行没人看的 rejection——所以 fixture 里
   * 把 pageerror 变成了失败，这条用例专门走它。
   */
  test('还没开过麦就关掉，不炸；再打开还能用', async ({ window }) => {
    await armAutoShadow(window)

    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveAttribute('data-on', 'false')

    await window.getByTestId('shadow-toggle').click() // 连跟读模式一起关
    await window.getByTestId('shadow-toggle').click() // 再开回来
    await window.getByTestId('auto-shadow-toggle').click()

    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})

/**
 * 降级（TDD §3.6）。**这条路平时一次都不会跑到**，所以必须自动验——
 * 靠"哪天权限真的被拒了再看看"是验不到的。
 *
 * 这里把 `getUserMedia` 换成一个必然 reject 的替身，而不是去关 Electron 的权限：
 * 实测主进程的 `setPermissionRequestHandler` 在有假设备时**根本不被调用**
 * （Chromium 走了另一条快路），拿它当开关会让这条用例永远绿——
 * 一个永远绿的降级用例比没有更糟。
 *
 * 替身只替掉浏览器 API 的那一次 reject，被验的是**我们自己**从
 * `NotAllowedError` 到"已切换为手动"的全链路：engine → store → 界面。
 * 真实的 `getUserMedia` 由上面三条用例走着。
 */
test.describe('拿不到麦克风时', () => {
  test('自动降级为手动，明确提示，而且跟读照常能用', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    // 用户在系统设置里拒了麦克风，就是这个错
    await window.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(Object.assign(new Error('denied by test'), { name: 'NotAllowedError' }))
    })

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()

    // 安静回退，但不沉默
    await expect(window.getByTestId('vad-error')).toContainText('已切换为手动')
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-status',
      'unavailable',
    )

    // 降级是运行期行为，不用重开应用；跟读体验和 v0 一模一样
    const first = window.getByTestId('sentence').first()
    await first.click()
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')

    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '1')
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-phase',
      'idle',
    )
  })
})

/**
 * R0 的附和规则在**自动跟读**那条路上（v2-M1 §3.5）。
 *
 * 这一层是唯一跑真实 VAD 的，所以"开不开麦"只有在这里才验得到——
 * `tests/e2e` 那一层的 VAD 永远降级成手动（那台机器没麦克风时更是如此）。
 *
 * 判据和手动跟读**共用同一个** `shouldPauseForUnit`，这里验的是接线：
 * 不该停的单元 → 不进 `wait_speech`、不开麦；用户主动点的 → 照常开麦等跟读。
 */
test.describe('自动跟读 · 换人附和', () => {
  const FIXTURE = join(ROOT, 'tests', 'fixtures', 'speaker-change-en.json3')
  test.use({ captions: { path: FIXTURE, source: 'auto' } })

  /** 找第一句"换人开头 + ≤2 词"的附和 */
  const backchannelIndex = (window: Page) =>
    window.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-testid="sentence"]')]
      const el = nodes.find(
        (n) =>
          n.getAttribute('data-speaker-change') === 'true' &&
          (n.textContent ?? '').trim().split(/\s+/).filter(Boolean).length <= 2,
      )
      return el ? Number(el.getAttribute('data-index')) : -1
    })

  async function armed(window: Page) {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })
  }

  test('自动推进到换人附和时不开麦，直接播过去', async ({ window }) => {
    await armed(window)
    const idx = await backchannelIndex(window)
    expect(idx, '替身里应该有换人开头的 ≤2 词附和').toBeGreaterThan(0)

    // 自动推进过来：先播前一句，再点「继续」
    await window.getByTestId('sentence').nth(idx - 1).click()
    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-index',
      String(idx),
    )
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-sticky', '')

    /**
     * ⚠️ 这里**不 seek**。附和单元只有几百毫秒（`"Yeah."` 480ms），
     * 而进度条 step 是 1000ms——seek 会落到单元外面，断言就在验别的东西了。
     * 直接让假播放器播过去。
     */
    await expect
      .poll(async () =>
        Number(await window.locator('[data-testid="shadow-bar"]').getAttribute('data-index')),
      )
      .toBeGreaterThan(idx)
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-phase',
      'idle',
    )
  })

  /** 用户主动点的那一句照常停 → 自动跟读也该开麦等他读 */
  test('用户主动点击换人附和时，照常开麦等跟读', async ({ window }) => {
    await armed(window)
    const idx = await backchannelIndex(window)

    await window.getByTestId('sentence').nth(idx).click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-sticky',
      String(idx),
    )

    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-phase',
      'wait_speech',
      { timeout: 20_000 },
    )
    await expect(window.getByTestId('auto-shadow-state')).toContainText('等你开口')
  })
})

/**
 * 视频库那条换视频 / 删视频的路，会不会把自动跟读弄坏（v2-M2 §4A）。
 *
 * 这一层是唯一跑**真实 VAD 引擎**的，所以"引擎还在不在、麦克风有没有泄漏、
 * 换完视频还起不起得来"只有在这里才证得了——`tests/e2e` 那一层的 VAD
 * 永远降级成手动，这两条用例在那边会双双假绿。
 */
test.describe('视频库 · 自动跟读', () => {
  /** 侧栏里某个视频那一项的标题按钮 */
  const libraryTitle = (window: Page, videoId: string) =>
    window.locator(`[data-testid="library-item"][data-video-id="${videoId}"]`)
      .getByTestId('library-open')

  const URL_B = 'https://www.youtube.com/watch?v=NQSjGEYAbJE'

  /**
   * 从侧栏换视频走的是 PlayPage 那个唯一的 `openVideo`，跟读 / 麦克风的
   * 重置全由它里面的 `load()` 负责。这条钉的是"列表这条路没有绕开它"：
   * 绕开了的话麦克风会留在开着的状态——系统状态栏那个小点一直亮，
   * 而应用里已经没有任何界面对应它了。
   */
  test('自动跟读开着时从侧栏换视频：引擎还在、麦克风收掉、不报错', async ({ window }) => {
    await armAutoShadow(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 先真的进到"在听"的状态，这样"换视频之后不听了"才有东西可验
    const first = window.getByTestId('sentence').first()
    const endMs = Number(await first.getAttribute('data-end-ms'))
    await first.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })

    // 加载第二个视频，再从侧栏切回第一个
    await window.getByTestId('url-input').fill(URL_B)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await libraryTitle(window, 'UF8uR6Z6KLc').click()
    await window
      .locator('[data-testid="player-status"][data-video-id="UF8uR6Z6KLc"]')
      .waitFor()

    // 换视频之后不该还在听上一句
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
    // 引擎没被拆掉也没降级——新视频上照常可用
    await expect(bar).toHaveAttribute('data-vad-status', 'ready')
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })

  /**
   * 删掉正在播的视频 → 回到"等待链接" → 加载另一个 → 自动跟读还起得来。
   *
   * 这条钉的是 PlayPage `resetToIdle` 里那句 `setShadowMode(false)`。
   * `teardown()` 会把引擎拆掉并把 vadStatus 置回 'off'，但它**不动 shadowMode**。
   * 不补那一句的话，加载新视频时 shadowMode 仍是 true →
   * `setShadowMode` 不会被调用 → `ensureEngine()` 永远没人触发 →
   * **自动跟读静默地不工作**：开关还亮着"自动跟读 ✓"，而它什么都不做。
   * 界面上没有任何报错，`tests/e2e` 那一层也验不到（那边引擎本来就起不来）。
   */
  test('删掉正在播的视频之后，下一个视频上自动跟读照常起得来', async ({ window }) => {
    await armAutoShadow(window)
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveAttribute('data-on', 'true')

    // 从侧栏删掉正在播的这个
    await window
      .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
      .getByTestId('library-check')
      .click()
    await window.getByTestId('library-remove').click()
    await window.getByTestId('library-confirm-ok').click()

    // 回到等待链接：跟读模式也跟着关了，状态自洽
    await expect(window.getByTestId('status-label')).toHaveText('等待链接')
    /*
      v2-M5 起跟读卡片**退回空状态**而不是整个消失（§7.1 的 01 号状态）。
      验的东西没变：跟读模式确实关了、也没有字幕可跟读了。
    */
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-has-units', 'false')
    await expect(window.getByTestId('shadow-toggle')).toHaveAttribute('data-on', 'false')

    // 换一个视频，重新开跟读
    await window.getByTestId('url-input').fill(URL_B)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await expect(window.getByTestId('shadow-toggle')).toHaveAttribute('data-on', 'false')
    await window.getByTestId('shadow-toggle').click()

    // 自动跟读的开关是存在库里的，仍然开着——所以这里不用再点一次。
    // 引擎必须自己重新起来（这正是漏掉 setShadowMode(false) 时起不来的那一步）
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveAttribute('data-on', 'true')
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})

/**
 * 「边听边揭」在**真实 VAD 引擎在场**时的揭开时机（v2-M2 §4B.3，第 4 步）。
 *
 * ⚠️ **这一层验不到"真人说完话 → onSpeechEnd → 自动续播 → 揭开"**：
 * Chromium 的 `--use-file-for-fake-audio-capture` 在 Electron 下不生效
 * （见 src/vad/engine.ts 的实测结论），合成麦克风只给设备不给内容；
 * 唯一的缝 `window.__vadTestStream` 需要一段**真实语音**的 MediaStream，
 * 仓库里没有这样的素材。
 *
 * 风险为什么可控：自动续播在 M1 就被实现成**调用手动的那个 `shadowContinue`**
 * （§3.8 ④），而揭开就挂在 `shadowContinue` 内部——两条路走的是同一行代码。
 * 这里验的是"真实引擎在场时这条路仍然成立、而且揭开没把麦克风/状态机带坏"。
 * "模型认不认得出说完了"归真机手测（M2 的真机清单里有这一条）。
 */
test.describe('边听边揭 · 自动跟读', () => {
  /** 开到「边听边揭」+ 100%，再开跟读和自动跟读 */
  async function armRevealMask(window: Page) {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('mask-mode-reveal').click()
    await window.getByTestId('mask-ratio-100').click()

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })
  }

  /** 第 index 句还有没有盖着的色块 */
  const stillMasked = (window: Page, index: number) =>
    window.evaluate(
      (i) =>
        document.querySelectorAll('[data-testid="sentence"]')[i].querySelectorAll('.mask').length >
        0,
      index,
    )

  /** 把播放头挪到第 index 句快结束的地方 */
  async function playToEndOf(window: Page, index: number) {
    const el = window.getByTestId('sentence').nth(index)
    const start = Number(await el.getAttribute('data-start-ms'))
    const end = Number(await el.getAttribute('data-end-ms'))
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor(Math.max(start, end - 1500) / step) * step)))
    const toggle = window.getByTestId('play-toggle')
    if ((await toggle.getAttribute('data-playing')) !== 'true') await toggle.click()
  }

  test('停在句末等开口时仍然遮着；按「继续」才揭开，麦克风和状态机都没被带坏', async ({
    window,
  }) => {
    await armRevealMask(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    await window.getByTestId('sentence').first().click()
    await playToEndOf(window, 0)

    // 停下来、开始听用户开口
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    // 还没跟读完 —— 绝不能提前揭开
    expect(await stillMasked(window, 0), '等开口时这一句本该还遮着').toBe(true)

    /**
     * 「继续」和自动跟读检测到读完之后走的是**同一个 shadowContinue**，
     * 揭开就挂在它内部。
     */
    await window.getByTestId('shadow-continue').click()
    await expect.poll(() => stillMasked(window, 0), { timeout: 5000 }).toBe(false)

    // 揭开没把这一层带坏：麦克风交还、引擎还在、没有降级提示
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
    await expect(bar).toHaveAttribute('data-vad-status', 'ready')
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})

/**
 * **注入一段真实语音，走完"模型认出人声 → 状态机 → 自动续播"整条路**
 * （v2-M4 §6.6，第 1 步）。
 *
 * 在这条用例之前，这一层只验得到"模型和 wasm 后端起不起得来"：
 * Chromium 的 `--use-file-for-fake-audio-capture` 在 Electron 下不生效，
 * 合成麦克风只给设备不给内容，于是"认不认得出人声"只能靠人对着麦克风说话
 * （文件头和 M2 的注释都写着这件事）。
 *
 * 现在素材有了（`scripts/make-speech-fixture.mjs` 用系统自带的 `say` 离线生成
 * 一段真实合成语音），这条路就能自动验了。**它是 M4 录音功能的地基**：
 * 录音的音频就是从 `onSpeechEnd` 里带回来的，没有这条用例，
 * "录到的到底是不是那段话"在改之前和改之后都没法客观确认。
 *
 * 这一条**只验到自动续播**，刻意不碰录音——录音还没实现。
 */
test.describe('注入的真实语音', () => {
  test('模型认出这段话、读完之后自动续播到下一句', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    // ⚠️ 必须在开自动跟读**之前**注入：那条缝是在 createVadEngine() 里读的
    const speech = await injectSpeech(window)
    expect(speech.durationMs, '替身应该是一段一两秒的语音').toBeGreaterThan(1000)

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })

    const bar = window.locator('[data-testid="shadow-bar"]')

    // 停在第一句句末等开口
    const first = window.getByTestId('sentence').first()
    const endMs = Number(await first.getAttribute('data-end-ms'))
    await first.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })

    /**
     * 念出来。**不先 await 念完再断言**：`speaking` 只在念的过程中成立，
     * 念完之后状态机已经走到 silence / idle 了，那样断言永远抓不到它。
     */
    const spoken = speech.speak()
    await expect(bar).toHaveAttribute('data-vad-phase', 'speaking', { timeout: 20_000 })
    await expect(window.getByTestId('auto-shadow-state')).toContainText('正在听')
    await spoken

    /**
     * 读完 → 静音倒计时 → 自动续播到第二句。
     * 这一步证明的是整条链都通了：真实音频 → 真实模型 → 我们的状态机 → 播放器。
     *
     * ⚠️ **这一条才是判据，上面那个 `speaking` 不是。** 实测合成麦克风自己
     * 也会蹭出一次 `speech-start`（见 fixtures.ts 的注释），所以只断言
     * "走到了 speaking" 会假绿；它**以 misfire 收场**，永远走不到这里。
     * 不注入语音时这条断言必然红（2026-10-15 验过：相位停在 timed_out、
     * data-index 一直是 0）。
     */
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})

/**
 * **录音：真实模型交回来的音频真的落到了磁盘上**（v2-M4 §6.2 / §6.4，第 2 步）。
 *
 * 只有这一层证得了这件事。别的层都不行：
 *   · `tests/e2e` 那边 VAD 永远降级成手动，`onSpeechEnd` 一次都不会来——
 *     那一层的录音用例只能自己造字节（验的是通道，不是音频）；
 *   · 单测里音频是 `new Float32Array(n).fill(0.5)`，验得了拼接，
 *     验不了"vad-web 到底给不给我们音频"。
 * 这正是"替身不发真实请求，请求形状就验不到"的同一类风险：
 * v1 把 `onSpeechEnd` 的那个参数丢掉了整整一期，而所有测试都是绿的。
 */
test.describe('录音 · 真实语音落盘', () => {
  /** 开到"停在第一句句末、等你开口"，录音已打开、引擎就绪 */
  async function armRecording(window: Page) {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="player-status"][data-status="ready"]').waitFor()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    // 录音默认关（§6.5），先在设置页打开
    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await expect(window.getByTestId('record-enabled')).toHaveAttribute('data-on', 'true')
    await window.getByTestId('settings-close').click()

    // ⚠️ 注入必须在建引擎之前
    const speech = await injectSpeech(window)

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })

    return speech
  }

  /** 停在第 index 句句末等开口 */
  async function waitAtEndOf(window: Page, index: number) {
    const el = window.getByTestId('sentence').nth(index)
    const endMs = Number(await el.getAttribute('data-end-ms'))
    await el.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-phase',
      'wait_speech',
      { timeout: 20_000 },
    )
  }

  /** 问一遍主进程：这个视频有录音的句子（走真实 IPC） */
  const listed = (window: Page) =>
    window.evaluate(() => globalThis.window.api.listRecordings('UF8uR6Z6KLc'))

  test('读一句 → WAV 落盘，时长和那段语音对得上，字节能取回来', async ({ window }) => {
    const speech = await armRecording(window)
    await waitAtEndOf(window, 0)

    await speech.speak()

    // 存盘是 speech-end 之后异步做的，等索引里出现这一句
    await expect.poll(async () => (await listed(window)).length, { timeout: 20_000 }).toBe(1)

    const [entry] = await listed(window)
    expect(entry.unitIndex).toBe(0)

    /**
     * 时长：那段语音约 1.7 秒，前后还带着 vad-web 的留白
     * （`preSpeechPadMs` 800ms + redemption 约 400ms，§6.2）。
     * 所以**只能给一个区间**——给死值会在别的机器 / 别的模型版本上变红。
     * 区间下限钉的是"真的录到了这段话"（不是几十毫秒的误触发），
     * 上限钉的是"没把整个视频都录进去"。
     */
    expect(entry.durationMs).toBeGreaterThan(speech.durationMs * 0.8)
    expect(entry.durationMs).toBeLessThan(speech.durationMs + 3000)

    // 字节数和时长自洽：WAV 16kHz/16bit/单声道 = 32 字节/毫秒，外加 44 字节头
    expect(entry.bytes).toBe(44 + Math.round((entry.durationMs / 1000) * 16_000) * 2)

    // 落库时记下了"录的时候那一句什么样"（§6.4 的失效判定依据）
    const sentence = await window.getByTestId('sentence').first().textContent()
    expect(entry.text).toBe(sentence?.trim())
    expect(entry.startMs).toBe(
      Number(await window.getByTestId('sentence').first().getAttribute('data-start-ms')),
    )
    expect(entry.segSig).toMatch(/^v\d+:/)

    // 真的能取回来，而且是个像样的 WAV（RIFF 头）
    const head = await window.evaluate(async () => {
      const bytes = await globalThis.window.api.getRecording('UF8uR6Z6KLc', 0)
      return bytes ? Array.from(bytes.slice(0, 4)) : null
    })
    expect(head).toEqual([0x52, 0x49, 0x46, 0x46]) // 'RIFF'
  })

  /**
   * **一句里的多段语音按顺序拼成一条**（§6.2）。
   *
   * 段间空白必须落在 `redemptionMs`(400) 和 `silenceMs` 之间：比前者小会被
   * 当成一整段，比后者大就被判成"这一句读完了"（自动续播走掉）。
   * 默认 silenceMs 是 1000ms，留给我们的窗口只有 600ms——靠毫秒级走钢丝的
   * 用例必然间歇性变红。所以这里先把「静多久算读完」拉到 3 秒
   * （产品自带的旋钮，不是测试后门），再用 1.2 秒的空白。
   */
  test('一句里停顿两段，拼成一条录音（时长明显大于单段）', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    // 把"静多久算读完"拉到最大，给段间空白留出余量
    await window.getByTestId('vad-silenceMs').fill('3000')
    await expect(window.getByTestId('vad-settings')).toHaveAttribute('data-silence-ms', '3000')
    await window.getByTestId('settings-close').click()

    const speech = await injectSpeech(window)

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })

    await waitAtEndOf(window, 0)
    await speech.speak({ repeats: 2, gapMs: 1200 })

    await expect
      .poll(async () => (await listed(window))[0]?.durationMs ?? 0, { timeout: 20_000 })
      .toBeGreaterThan(speech.durationMs * 1.8)

    // 仍然只有**一条**录音：两段属于同一句，不是两句
    expect(await listed(window)).toHaveLength(1)
  })

  /**
   * ⚠️ **同一句读第二遍要覆盖，不能叠加**（§6.4 每句只保留最新一次）。
   *
   * 这条验的是 `newPass` 那条线真的接上了：状态机说"新一次"→ 接线层把上一遍
   * 攒着的片段扔掉。不接的话录音时长会越读越长，而界面上一切正常。
   */
  test('同一句再读一遍是覆盖：时长回到一遍的量级，不是两遍之和', async ({ window }) => {
    const speech = await armRecording(window)
    await waitAtEndOf(window, 0)

    await speech.speak()
    await expect.poll(async () => (await listed(window)).length, { timeout: 20_000 }).toBe(1)
    const first = (await listed(window))[0]

    // 「重复本句」：回到同一句重读
    await window.getByTestId('shadow-repeat').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-phase',
      'wait_speech',
      { timeout: 20_000 },
    )

    await speech.speak()
    // 存盘是异步的，等这一条的录制时间真的更新了再断言
    await expect
      .poll(async () => (await listed(window))[0]?.createdAt ?? 0, { timeout: 20_000 })
      .toBeGreaterThan(first.createdAt)

    const second = (await listed(window))[0]
    expect(await listed(window)).toHaveLength(1)
    // 一遍的量级（±50%），而不是两遍之和
    expect(second.durationMs).toBeLessThan(first.durationMs * 1.5)
  })

  test('录音开着也不改变自动跟读的行为：读完照常续播到下一句', async ({ window }) => {
    const speech = await armRecording(window)
    await waitAtEndOf(window, 0)

    await speech.speak()

    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})

/**
 * **手动跟读也录**（v2-M4 §6.1 / §6.2，第 4 步）：录音自己就是开麦的理由，
 * 而"听完了替你按继续"是另一件事。
 *
 * 这一组只有这一层验得到：`tests/e2e` 的 VAD 永远降级成手动，
 * 麦克风根本不会开，"该开的时候开、该关的时候关"在那边是空断言。
 */
test.describe('只开录音（自动跟读关着）', () => {
  /** 只在设置页开录音，不碰自动跟读 */
  async function armRecordOnly(window: Page) {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await expect(window.getByTestId('record-enabled')).toHaveAttribute('data-on', 'true')
    // 自动跟读一个字都没动
    await expect(window.getByTestId('vad-enabled')).toHaveAttribute('data-on', 'false')
    await window.getByTestId('settings-close').click()

    const speech = await injectSpeech(window)
    await window.getByTestId('shadow-toggle').click()
    // 录音也要麦克风，所以引擎照常起来
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })
    return speech
  }

  /** 停在第 index 句句末 */
  async function pauseAtEnd(window: Page, index = 0) {
    const el = window.getByTestId('sentence').nth(index)
    const endMs = Number(await el.getAttribute('data-end-ms'))
    await el.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(window.locator('[data-testid="shadow-bar"][data-paused="true"]')).toBeVisible({
      timeout: 20_000,
    })
  }

  const listed = (window: Page) =>
    window.evaluate(() => globalThis.window.api.listRecordings('UF8uR6Z6KLc'))

  /**
   * ⚠️ **两个都关时，引擎压根不该起来**（和 v2-M4 之前一个字不差）。
   * 不验这条的话，"录音默认关"就可能变成"应用一开跟读就悄悄要麦克风"——
   * 而那正是 ensureEngine 当初那段注释要避免的事。
   */
  test('录音和自动跟读都关着：不建引擎、不要权限、麦克风始终关着', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('shadow-toggle').click()
    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-vad-status', 'off')
    await expect(bar).toHaveAttribute('data-mic', 'closed')

    // 停到句末：手动跟读照常停，但麦克风仍然是关的
    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-vad-status', 'off')
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
    // 录音那个徽标也不该出现
    await expect(window.getByTestId('record-badge')).toHaveCount(0)
  })

  /** 只开录音：**只在跟读停顿期间**开麦，播放时必须是关的（§6.2 / v1 §3.3） */
  test('只开录音：播放时麦关、停在句末才开麦、按「继续」立刻关掉', async ({ window }) => {
    await armRecordOnly(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 正在播第一句：麦必须是关的（否则会把视频自己的声音录进去）
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await expect(window.getByTestId('record-badge')).toContainText('录音开着')

    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech')
    await expect(window.getByTestId('record-badge')).toContainText('正在录')

    // 手动继续：麦立刻收掉
    await window.getByTestId('shadow-continue').click()
    await expect(bar).toHaveAttribute('data-mic', 'closed')
  })

  /**
   * 核心那一条：**录下来了，但不会自动续播**（§6.1 + 2026-10-15 的第 2 条修正）。
   */
  test('只开录音：读完这一句落盘，但不自动翻页，仍然停在这一句', async ({ window }) => {
    const speech = await armRecordOnly(window)
    const bar = window.locator('[data-testid="shadow-bar"]')
    await pauseAtEnd(window, 0)

    await speech.speak()

    // 录音落盘了
    await expect.poll(async () => (await listed(window)).length, { timeout: 20_000 }).toBe(1)
    const [entry] = await listed(window)
    expect(entry.unitIndex).toBe(0)
    expect(entry.durationMs).toBeGreaterThan(speech.durationMs * 0.8)

    // 但**没有**翻页：还停在第 0 句，phase 停在 standby，麦收掉了
    await expect(bar).toHaveAttribute('data-vad-phase', 'standby', { timeout: 20_000 })
    await expect(bar).toHaveAttribute('data-index', '0')
    await expect(bar).toHaveAttribute('data-paused', 'true')
    await expect(bar).toHaveAttribute('data-mic', 'closed')

    // 三个回听按钮出现了，可以听自己刚读的
    await expect(window.getByTestId('record-listen')).toBeVisible()

    // 要翻页只能自己按
    await window.getByTestId('shadow-continue').click()
    await expect(bar).toHaveAttribute('data-index', '1')
  })

  /**
   * 等太久没开口时**不说"已退回手动"**（第 4 步第 2 条）：
   * 用户从来就在手动，那句话只会让人以为坏了。麦照常收掉（不白占着）。
   */
  test('只开录音：等开口超时后收掉麦，但不弹"退回手动"的提示', async ({ window }) => {
    await armRecordOnly(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 把"等你开口最多等"调到最短（3 秒），省得干等 8 秒
    await window.getByTestId('settings-open').click()
    await window.getByTestId('vad-speechTimeoutMs').fill('3000')
    await window.getByTestId('settings-close').click()

    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })

    // 一声不出，等它超时
    await expect(bar).toHaveAttribute('data-vad-phase', 'timed_out', { timeout: 20_000 })
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await expect(window.getByTestId('vad-notice')).toHaveCount(0)
    /**
     * ⚠️ 光断言"没有第二行"是不够的（2026-10-16 补）：真正会说错话的是
     * **跟读栏那一行**。它原先无条件写着"第 1 句读完了"，而用户一个字都没读。
     * 这一条只开录音，所以还要确认它不提"自动跟读 / 退回手动"（§6C ⑩）。
     */
    const state = window.getByTestId('shadow-state')
    await expect(state).toContainText('没听到你开口')
    await expect(state).not.toContainText('读完了')
    await expect(state).not.toContainText('手动')
    // 仍然停在这一句，手动通道照常
    await expect(bar).toHaveAttribute('data-index', '0')
  })

  /**
   * 麦克风拿不到时，文案按**用途**说（第 4 步第 3 条）。
   * 只开了录音的人不该看到"自动跟读不可用"——他从没开过那个开关。
   */
  test('只开录音时拿不到麦克风：说"跟读录音不可用"，不提自动跟读', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(Object.assign(new Error('denied by test'), { name: 'NotAllowedError' }))
    })

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await window.getByTestId('settings-close').click()

    /**
     * ⚠️ 开录音这一下**还不会**去要麦克风：`ensureEngine` 要求跟读模式也开着
     * （v1 那段注释：不在用户表达任何跟读意图之前弹授权弹窗）。
     * 所以失败发生在点「跟读模式」这一刻。
     */
    await window.getByTestId('shadow-toggle').click()

    const err = window.getByTestId('vad-error')
    await expect(err).toContainText('没有麦克风权限')
    await expect(err).toContainText('跟读录音不可用')
    await expect(err).not.toContainText('自动跟读')
    await expect(err).not.toContainText('已切换为手动')

    // 设置页那一组自己也要说一声（只开录音的人不会去看自动跟读那一组）
    await window.getByTestId('settings-open').click()
    await expect(window.getByTestId('record-settings-error')).toContainText('跟读录音不可用')
    await expect(window.getByTestId('record-settings-error')).not.toContainText('自动跟读')
    await window.getByTestId('settings-close').click()

    // 跟读本身照常能用（和 v0 手动一模一样）
    await window.getByTestId('sentence').first().click()
    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '1')
  })

  /**
   * 两个开关共用一个麦克风：关掉**自动跟读**时，开着的录音不能跟着静默失效。
   * 这是 reconcileMic 存在的理由——各自 dropEngine 的话，
   * 开关还亮着「录音 ✓」而它什么都不录了，界面上没有任何迹象。
   */
  test('两个都开着时关掉自动跟读：引擎留着，录音照常工作', async ({ window }) => {
    await armRecordOnly(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 再把自动跟读也打开，然后只关掉它
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveAttribute('data-on', 'true')
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveAttribute('data-on', 'false')

    // 引擎还在、录音还开着
    await expect(bar).toHaveAttribute('data-vad-status', 'ready')
    await expect(window.getByTestId('record-badge')).toBeVisible()
    await expect(window.getByTestId('vad-error')).toHaveCount(0)

    // 照常停在句末、照常开麦
    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })
  })

  /** 反过来：关掉录音、自动跟读还开着时，引擎也该留着 */
  test('两个都开着时关掉录音：引擎留着，自动跟读照常工作', async ({ window }) => {
    await armRecordOnly(window)
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.getByTestId('auto-shadow-toggle')).toHaveAttribute('data-on', 'true')

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await expect(window.getByTestId('record-enabled')).toHaveAttribute('data-on', 'false')
    await window.getByTestId('settings-close').click()

    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-vad-status', 'ready')
    await expect(window.getByTestId('record-badge')).toHaveCount(0)
    await expect(window.getByTestId('vad-error')).toHaveCount(0)

    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })
    await expect(window.getByTestId('auto-shadow-state')).toContainText('等你开口')
  })

  /** 两个都关掉：引擎必须被拆掉、麦克风收回去 */
  test('两个都关掉之后：引擎拆掉、麦克风关上', async ({ window }) => {
    await armRecordOnly(window)
    await pauseAtEnd(window, 0)
    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await window.getByTestId('settings-close').click()

    await expect(bar).toHaveAttribute('data-vad-status', 'off')
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
  })
})

/**
 * **「停在当前句」只有在自动跟读开着时才有意义**（v2-M4 §6.3，第 3 步）。
 *
 * tests/e2e 那一层的 VAD 永远降级成手动，于是"录完 / 听完会不会被自动续播带走"
 * 在那边根本复现不出来——而这恰恰是 2026-10-15 定下那两条修正要防的事：
 *   · 听完回到"等你开口"的话，用户听完随口一声"嗯"就会覆盖录音并续播；
 *   · 重录录完立刻续播的话，用户根本没机会听这一遍读得怎么样。
 * 所以这一组必须跑在真实引擎 + 真实语音上。
 */
test.describe('录音 · 停在当前句', () => {
  /** 开到"自动跟读 + 录音都开着、引擎就绪、停在第 0 句句末" */
  async function armBoth(window: Page) {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await window.getByTestId('settings-close').click()

    const speech = await injectSpeech(window)

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })

    const first = window.getByTestId('sentence').first()
    const endMs = Number(await first.getAttribute('data-end-ms'))
    await first.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-phase',
      'wait_speech',
      { timeout: 20_000 },
    )
    return speech
  }

  const listed = (window: Page) =>
    window.evaluate(() => globalThis.window.api.listRecordings('UF8uR6Z6KLc'))

  /**
   * 「重录」这一遍**恒不自动续播**，哪怕自动跟读开着（2026-10-15 定）。
   */
  test('重录：读完停在当前句，不续播——而同一条路在普通跟读下是会续播的', async ({ window }) => {
    const speech = await armBoth(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 先正常读一句：这一遍**会**续播（对照组，证明环境是好的）
    await speech.speak()
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })

    // 回到第 0 句（它已经有录音了），点「重录」
    await window.getByTestId('sentence').first().click()
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    await expect(window.getByTestId('record-redo')).toBeVisible()
    await window.getByTestId('record-redo').click()

    // 重录这一遍读完 → 停在第 0 句，phase 是 standby，麦收掉
    await speech.speak()
    await expect(bar).toHaveAttribute('data-vad-phase', 'standby', { timeout: 20_000 })
    await expect(bar).toHaveAttribute('data-index', '0')
    await expect(bar).toHaveAttribute('data-paused', 'true')
    // 录音确实重录了（这一句还在、而且是新的）
    expect((await listed(window)).map((e) => e.unitIndex)).toContain(0)
  })

  /**
   * ⚠️ 这条是那两条修正的**正面证据**：停在当前句之后**再出声也不会**
   * 覆盖录音、也不会续播——因为麦克风是关着的。
   *
   * 不这么做的话（回到 wait_speech），用户听完随口一声"嗯"就同时干了两件事：
   * 把刚录的那条覆盖成一声"嗯"，再把视频翻到下一句。
   */
  test('停在当前句之后再出声：不续播、录音也没被覆盖', async ({ window }) => {
    const speech = await armBoth(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 读一句 → 续播到第 1 句 → 回到第 0 句并重录，借重录进入 standby
    await speech.speak()
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })
    await window.getByTestId('sentence').first().click()
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    await window.getByTestId('record-redo').click()
    await speech.speak()
    await expect(bar).toHaveAttribute('data-vad-phase', 'standby', { timeout: 20_000 })

    const before = (await listed(window)).find((e) => e.unitIndex === 0)
    expect(before, '重录之后第 0 句该有一条录音').toBeTruthy()

    // 用户在 standby 下又出了声（"嗯"）
    await speech.speak()
    // 等够久：倒计时 + 两个轮询周期都过去了
    await window.waitForTimeout(2000)

    await expect(bar).toHaveAttribute('data-vad-phase', 'standby')
    await expect(bar).toHaveAttribute('data-index', '0')
    const after = (await listed(window)).find((e) => e.unitIndex === 0)
    expect(after?.createdAt, '录音不该被这一声覆盖').toBe(before?.createdAt)
  })

  /** 回听期间麦克风必须是关的，否则外放的声音会被收回去、触发续播 */
  test('回听时麦收掉：播录音期间不会被自己的声音续播', async ({ window }) => {
    const speech = await armBoth(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    await speech.speak()
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })
    await window.getByTestId('sentence').first().click()
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })

    await window.getByTestId('record-listen').click()
    await expect(bar).toHaveAttribute('data-vad-phase', 'reviewing')
    await expect(bar).toHaveAttribute('data-record', 'reviewing')

    // 回听期间注入语音：麦是关的，什么都不该发生
    await speech.speak()
    await expect(bar).toHaveAttribute('data-index', '0')
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})

/**
 * 不停的单元（换人附和）在自动跟读那条路上播过去时也要揭开。
 *
 * **只有这一层验得到**：`tests/e2e` 那边 VAD 永远降级成手动，
 * "不开麦直接播过去"这条路在那边走的不是同一段代码。
 */
test.describe('边听边揭 · 自动跟读 · 换人附和', () => {
  const FIXTURE2 = join(ROOT, 'tests', 'fixtures', 'speaker-change-en.json3')
  test.use({ captions: { path: FIXTURE2, source: 'auto' } })

  test('附和不开麦、直接播过去，那一句跟着揭开', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('mask-mode-reveal').click()
    await window.getByTestId('mask-ratio-100').click()
    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
      timeout: 60_000,
    })

    const idx = await window.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-testid="sentence"]')]
      const el = nodes.find(
        (n) =>
          n.getAttribute('data-speaker-change') === 'true' &&
          (n.textContent ?? '').trim().split(/\s+/).filter(Boolean).length <= 2,
      )
      return el ? Number(el.getAttribute('data-index')) : -1
    })
    expect(idx, '这份替身里没有换人附和，用例验不到东西').toBeGreaterThan(0)

    const masked = (i: number) =>
      window.evaluate(
        (n) =>
          document.querySelectorAll('[data-testid="sentence"]')[n].querySelectorAll('.mask')
            .length > 0,
        i,
      )
    expect(await masked(idx)).toBe(true)

    // 从前一句进来，让跟读推进到这个附和
    await window.getByTestId('sentence').nth(idx - 1).click()
    const prev = window.getByTestId('sentence').nth(idx - 1)
    const start = Number(await prev.getAttribute('data-start-ms'))
    const end = Number(await prev.getAttribute('data-end-ms'))
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor(Math.max(start, end - 1500) / step) * step)))
    const toggle = window.getByTestId('play-toggle')
    if ((await toggle.getAttribute('data-playing')) !== 'true') await toggle.click()

    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-paused',
      'true',
      { timeout: 20_000 },
    )
    await window.getByTestId('shadow-continue').click()

    // 附和不停、不开麦、直接播过去 → 揭开
    await expect.poll(() => masked(idx), { timeout: 20_000 }).toBe(false)
    await expect(window.getByTestId('vad-error')).toHaveCount(0)
  })
})


/**
 * 录音空间上限（v2-M4 §6.7，第 6 步）—— **真实语音那一侧**。
 *
 * tests/e2e 那一组验的是契约和界面：字节由测试自己造，等价于"这一句已经录过了"。
 * 这一层验的是另外两件事，而且**只有这一层验得到**（tests/e2e 的麦克风永远
 * 拿不到，那边的 `data-mic` 恒为 closed，断言全是假绿）：
 *   · 真的用麦克风录了一句、真的越过了上限、**下一句真的没落盘**；
 *   · 满了之后**该不该开麦**——这一条按用途分（见每条用例的注释）。
 *
 * 上限缩到 20KB：一段 1.7 秒的真实语音编成 WAV 约 80KB（16kHz、16-bit），
 * 所以**第一句就会越线**，正好用来验"越线那一句让它录完"。
 */
test.describe('录音 · 空间上限', () => {
  test.use({ recordMaxBytes: '20480' })

  const listed = (window: Page) =>
    window.evaluate(() => globalThis.window.api.listRecordings('UF8uR6Z6KLc'))
  const used = (window: Page) => window.evaluate(() => globalThis.window.api.recordingUsage())

  /** 绕过界面直接塞一条超过上限的录音（"打开应用时就已经满了"） */
  const seedFull = (window: Page) =>
    window.evaluate(() =>
      globalThis.window.api.saveRecording({
        videoId: 'UF8uR6Z6KLc',
        unitIndex: 9,
        bytes: new Uint8Array(25_000).fill(7),
        durationMs: 800,
        startMs: 0,
        endMs: 800,
        text: 'seeded',
        segSig: null,
      }),
    )

  /** 加载视频 + 在设置页开录音（自动跟读一个字不动） */
  async function openWithRecord(window: Page) {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await expect(window.getByTestId('record-enabled')).toHaveAttribute('data-on', 'true')
    await window.getByTestId('settings-close').click()
  }

  /** 停到第 index 句句末（只等"跟读停下来"，不等 VAD——满了的时候它不会开麦） */
  async function pauseAtEnd(window: Page, index: number) {
    const el = window.getByTestId('sentence').nth(index)
    const endMs = Number(await el.getAttribute('data-end-ms'))
    await el.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-paused', 'true', {
      timeout: 20_000,
    })
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-index',
      String(index),
    )
  }

  /**
   * ⚠️ **只开录音 + 已满 → 不开麦**（2026-10-16 Xixi 定）。
   *
   * 开着麦**什么都换不来**：不录（主进程在拒），也不翻页（自动跟读关着），
   * 而界面上 `data-mic` 是 open、徽标亮着"正在录"——用户只会以为还在录。
   * 一个既无用又误导的开麦，不如不开。
   *
   * 这条用例**自带破坏验证**：同一次运行里，第 0 句（还没满）必须是
   * `data-mic="open"`，第 1 句（已满）必须全程 closed。
   *   · 把 micNeed 里那个 `&& !full` 去掉 → 第 1 句那几条红；
   *   · 反过来，要是麦压根就没开过（比如引擎建不起来）→ 第 0 句那条红。
   * 少了任何一边，"因为满了才不开麦"都证明不了。
   *
   * 实测（2026-10-16，去掉 `&& !full` 跑了一遍）：这条和下面第三条当场红
   * （`data-vad-phase` 变 `timed_out`、`data-vad-status` 变 `ready`），
   * 而「自动跟读开着」那条照常绿——正好是这条规则要划的那道界。
   * ⚠️ 单看 `data-mic` 会**假绿**：麦开了又因为等开口超时而关掉，
   * 断言跑到的时候它已经是 closed 了。所以必须连 phase 一起钉
   * （没人要麦时状态机压根不进 wait_speech），再隔两秒复查一遍。
   */
  test('只开录音且已满：不开麦（没满时是开的，这是同一条用例里的对照）', async ({ window }) => {
    await openWithRecord(window)
    const speech = await injectSpeech(window) // ⚠️ 注入必须在建引擎之前
    await window.getByTestId('shadow-toggle').click()
    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-vad-status', 'ready', { timeout: 60_000 })

    // ── 对照：还没满，停在句末就开麦 ──
    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })
    await expect(window.getByTestId('record-badge')).toContainText('正在录')

    // 读一句 → 落盘，而且这一下越过了上限（§6.7：越线那一句让它录完）
    await speech.speak()
    await expect.poll(async () => (await listed(window)).length, { timeout: 20_000 }).toBe(1)
    expect((await used(window)).bytes).toBeGreaterThan(20_480)
    await expect(window.getByTestId('record-badge')).toContainText('空间已满', { timeout: 20_000 })

    // ── 已满：下一句不开麦，而且是**全程**不开 ──
    await window.getByTestId('shadow-continue').click()
    await pauseAtEnd(window, 1)
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    // 没人要麦 → 状态机压根不进 wait_speech（这就是麦关着的结构性原因）
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')

    // 等几秒再看一遍：不是"还没来得及开"，而是真的不开
    await window.waitForTimeout(2000)
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await expect(bar).toHaveAttribute('data-record-full', 'true')
    // 标记一直看得见，而且说的是"已暂停"而不是"正在录"（§6.7 第 5 条）
    await expect(window.getByTestId('record-badge')).toContainText('空间已满')

    // 对着麦说话也录不进来（麦是关的，连 speech-end 都不会有）
    await speech.speak()
    await window.waitForTimeout(1500)
    expect((await listed(window)).map((e) => e.unitIndex)).toEqual([0])
  })

  /**
   * ⚠️ **自动跟读开着 + 已满 → 照常开麦**（判断 2 不变）。
   *
   * 它要麦是为了"听你读完了没有"，那件事和磁盘满不满毫无关系——
   * 停掉等于顺手废掉另一个功能（用户会看到"读完不翻页了"，
   * 而他开的根本是另一个开关）。录音那一侧照旧被拒、照旧说清楚。
   */
  test('自动跟读开着且已满：照常开麦、照常续播，只是这一句不落盘', async ({ window }) => {
    await openWithRecord(window)
    const speech = await injectSpeech(window)
    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()
    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-vad-status', 'ready', { timeout: 60_000 })

    // 第 0 句：存得下（越线那一句），读完自动续播到第 1 句
    await pauseAtEnd(window, 0)
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    await speech.speak()
    await expect.poll(async () => (await listed(window)).length, { timeout: 20_000 }).toBe(1)
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })
    await expect(window.getByTestId('record-badge')).toContainText('空间已满')

    // 第 1 句：已经满了，但自动跟读还要麦 → 照常开麦、照常等开口
    await pauseAtEnd(window, 1)
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    await expect(bar).toHaveAttribute('data-mic', 'open')

    await speech.speak()

    // 录音被拒、说清楚了"去清理"；索引里仍然只有第 0 句
    await expect(window.getByTestId('record-error')).toContainText('清理', { timeout: 20_000 })
    expect((await listed(window)).map((e) => e.unitIndex)).toEqual([0])
    // 自动续播照旧（它没被录音那一侧的失败带坏）
    await expect(bar).toHaveAttribute('data-index', '2', { timeout: 20_000 })
  })

  /**
   * **开应用时就已经满了**（§6.7 的"启动时也检查一次"）+ 清理之后自己恢复。
   *
   * 这一条验的是最硬的那一侧：满着开跟读，引擎**压根不建**——
   * 不要权限、不碰麦克风（`data-vad-status` 一直是 off）。
   * 然后点徽标清理，麦克风**自己回来**：这条路上没有任何开关被动过，
   * 靠的是 syncVad 里那一下自愈（见 player.ts 的注释）。
   * 没有它的话，用户清理完看着"⏺ 录音开着"而麦永远不会再开。
   */
  test('一开应用就满着：不建引擎、不要权限；清理之后麦克风自己回来', async ({ window }) => {
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    // 先把空间占满，再打开录音开关（开关那一下会把占用读回来）
    expect((await seedFull(window)).ok).toBe(true)
    await window.getByTestId('settings-open').click()
    await window.getByTestId('record-enabled').click()
    await expect(window.getByTestId('record-settings')).toHaveAttribute('data-full', 'true')
    await window.getByTestId('settings-close').click()

    await injectSpeech(window)
    await window.getByTestId('shadow-toggle').click()
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 引擎压根没建：没有权限弹窗、没有麦克风
    await expect(bar).toHaveAttribute('data-vad-status', 'off')
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await pauseAtEnd(window, 0)
    await window.waitForTimeout(1500)
    await expect(bar).toHaveAttribute('data-vad-status', 'off')
    await expect(bar).toHaveAttribute('data-mic', 'closed')
    await expect(window.getByTestId('record-badge')).toContainText('空间已满')

    // 点徽标 → 确认 → 删掉全部录音
    await window.getByTestId('record-badge').click()
    await window.getByTestId('record-cleanup-ok').click()
    await expect.poll(async () => (await used(window)).bytes).toBe(0)

    // 不满了 → 引擎自己起来、麦自己开（还停在第 0 句句末）
    await expect(bar).toHaveAttribute('data-vad-status', 'ready', { timeout: 60_000 })
    await expect(bar).toHaveAttribute('data-mic', 'open', { timeout: 20_000 })
    await expect(window.getByTestId('record-badge')).toContainText('正在录')
    await expect(window.getByTestId('record-limit-notice')).toHaveCount(0)
  })
})

/**
 * 等开口超时时，跟读栏**只说一句话，而且是真的那句**
 * （2026-10-16 Xixi 真机发现：两行互相打架）。
 *
 * ## 真机上看到的
 *
 * 开着自动跟读、停在句末不出声，跟读栏上同时挂着两行：
 *   · "第 5 句读完了 — 跟读后按空格继续"  ← 用户压根没开口
 *   · "等了一会儿没听到你开口，先退回手动——按空格继续"
 *
 * ## 为什么自动测试没拦住
 *
 * 超时这件事当时被存了**两份**：`auto.phase === 'timed_out'`，外加 store 里
 * 另存的一句 `vadNotice`。两份各渲染一行，而**那一行字从来没被正面钉过**——
 * 整个仓库里关于它的断言只有一条反面的（"只开录音时不该出现"）。
 * 没人验过的文案，怎么写都"绿"。
 *
 * ## 现在
 *
 * 那句话由 phase 推出来，只有一行（PlayerControls 的 `pausedLabel`）。
 * 这一组从两边夹住它：超时时**不许**说"读完了"、**必须**说清为什么停着，
 * 而且不许再冒出第二行。
 */
test.describe('等开口超时时的提示', () => {
  test('自动跟读开着：只有一行，而且不说"读完了"', async ({ window }) => {
    await armAutoShadow(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    // 把"等你开口最多等"调到最短（3 秒），省得干等 8 秒
    await window.getByTestId('settings-open').click()
    await window.getByTestId('vad-speechTimeoutMs').fill('3000')
    await window.getByTestId('settings-close').click()

    // 停在第 0 句句末，一声不出
    const el = window.getByTestId('sentence').nth(0)
    const endMs = Number(await el.getAttribute('data-end-ms'))
    await el.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))

    // 先确认它真的在等（不然下面的"超时"可能是别的原因）
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })
    const state = window.getByTestId('shadow-state')
    await expect(state).toContainText('读完了')

    await expect(bar).toHaveAttribute('data-vad-phase', 'timed_out', { timeout: 20_000 })

    // ⚠️ 这三条就是真机上那个 bug：
    await expect(state).toContainText('第 1 句')
    await expect(state).toContainText('没听到你开口')
    await expect(state, '超时了就不该再说"读完了"——用户一个字都没读').not.toContainText('读完了')
    // 不许再冒出第二行把话说回去
    await expect(window.getByTestId('vad-notice')).toHaveCount(0)

    // 视频没被带走，手动通道照常（这一行说的"按空格继续"是真的）
    await expect(bar).toHaveAttribute('data-index', '0')
    await expect(bar).toHaveAttribute('data-paused', 'true')
    await window.getByTestId('shadow-continue').click()
    await expect(bar).toHaveAttribute('data-index', '1')
  })

  /**
   * ⚠️ **破坏验证**：这一条正面钉住"没超时的时候**就该**说读完了"。
   *
   * 没有它的话，把 `pausedLabel` 写成"永远说没听到你开口"也能让上面那条绿——
   * 而那会在正常读完一句之后告诉用户"没听到你开口"，比原来的 bug 更糟。
   */
  test('没超时的时候照常说"读完了"（证明上面那条不是把话说死）', async ({ window }) => {
    const speech = await injectSpeech(window)
    await armAutoShadow(window)
    const bar = window.locator('[data-testid="shadow-bar"]')

    const el = window.getByTestId('sentence').nth(0)
    const endMs = Number(await el.getAttribute('data-end-ms'))
    await el.click()
    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))
    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 20_000 })

    const state = window.getByTestId('shadow-state')
    await expect(state).toContainText('读完了')
    await expect(state).not.toContainText('没听到你开口')

    // 真读一句 → 自动续播到下一句，那一句开始播时这一行又变回"正在读第 2 句"
    await speech.speak()
    await expect(bar).toHaveAttribute('data-index', '1', { timeout: 20_000 })
    await expect(state).toContainText('正在读第 2')
  })
})
