import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, findPackagedApp, loadVideo, shoot, test } from './fixtures'

/**
 * VAD 自动跟读在**打包产物**里的验收（v1-M7）。
 *
 * 为什么必须单独有这一层：VAD 的四个资源在 dev 和打包后走的是
 * **两条不同的加载路径**，而这条缝已经咬过一次——
 * ort 的 `.mjs` 放在 `public/` 下时构建产物一切正常、dev 下直接挂
 * （M4 的那个 fix）。这一层盯的是**反过来的那一半**：
 *
 *   dev 下 Vite 自己伺服文件                 → MIME、路径都由 Vite 兜着
 *   打包后由 renderer-server.ts 本地 http 伺服 → MIME、路径全是我们自己写的
 *
 * 具体到这次，打包这一侧独有的坑有三个：
 *   1. `/vad/` 是**绝对路径**。渲染进程如果退回 `file://` 加载，它会指向
 *      磁盘根目录，模型和 worklet 直接 404。（我们走本地 http，所以成立——
 *      但这件事必须被一条用例钉住，见「绝对路径为什么能成立」那条。）
 *   2. `.wasm` 的 **Content-Type**。`WebAssembly.instantiateStreaming` 校验它，
 *      不对就拒绝编译。dev 下 Vite 一直给的是对的，所以只有这里看得见。
 *   3. **CSP 是打包产物里那份**。dev 下 HMR 需要的宽松项掩盖不了什么，
 *      但 wasm 编译要 `'wasm-unsafe-eval'`，少了就是
 *      `Refused to compile or instantiate WebAssembly module`。
 *
 * ⚠️ 这一层**验不到"认不认得出人声"**——打包产物里没有测试缝
 * （`__vadTestStream` 只在开发构建存在），合成麦克风也只给设备不给内容。
 * 真人说话那部分归手测（见 VERIFY「打包版怎么手测自动跟读」）。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

interface Watcher {
  csp: string[]
  errors: string[]
  external: string[]
  local: string[]
}

/**
 * 把三件事同时盯住：CSP 违规、资源加载报错、非本地请求。
 *
 * CSP 违规要用 `securitypolicyviolation` 事件而不是只看控制台：
 * 控制台那条是给人看的文字，措辞随 Chromium 版本变；事件里有
 * `violatedDirective` / `blockedURI` 两个结构化字段，断言才站得住。
 */
async function watch(window: Page): Promise<Watcher> {
  const w: Watcher = { csp: [], errors: [], external: [], local: [] }

  window.on('console', (m) => {
    const t = m.text()
    if (/no available backend|Refused to|Failed to load|wasm streaming compile failed/i.test(t)) {
      w.errors.push(t)
    }
  })

  window.on('request', (r) => {
    const u = r.url()
    if (/^(devtools|data:|blob:|chrome|file:)/.test(u)) return
    if (/^http:\/\/(localhost|127\.0\.0\.1)/.test(u)) w.local.push(u)
    else w.external.push(u)
  })

  await window.evaluate(() => {
    const bag: string[] = []
    ;(globalThis as unknown as { __csp: string[] }).__csp = bag
    document.addEventListener('securitypolicyviolation', (e) => {
      bag.push(`${e.violatedDirective} ← ${e.blockedURI}`)
    })
  })

  return w
}

async function drainCsp(window: Page, w: Watcher): Promise<void> {
  w.csp.push(
    ...(await window.evaluate(() => (globalThis as unknown as { __csp: string[] }).__csp ?? [])),
  )
}

/** 一路开到"自动跟读引擎就绪" */
async function armAutoShadow(window: Page): Promise<void> {
  await loadVideo(window, URL)
  await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

  await window.getByTestId('shadow-toggle').click()
  await window.getByTestId('auto-shadow-toggle').click()

  // ready = 麦克风拿到了、模型下载并解析了、wasm 后端起来了
  await expect(window.locator('[data-testid="shadow-bar"][data-vad-status="ready"]')).toBeVisible({
    timeout: 60_000,
  })
}

test.describe('打包产物里的自动跟读', () => {
  test.use({ fakeMic: true })

  test('模型与 wasm 后端能初始化，没有 CSP 违规，也没有退去 CDN', async ({ window }) => {
    const w = await watch(window)

    await armAutoShadow(window)
    await drainCsp(window, w)

    // 降级提示出现就说明拿不到麦克风或初始化失败——这一层就是要把它变红
    await expect(window.getByTestId('vad-error')).toHaveCount(0)

    expect(w.errors, `打包产物里出现了资源/CSP 报错：\n${w.errors.join('\n')}`).toEqual([])
    expect(w.csp, `打包产物里有 CSP 违规：\n${w.csp.join('\n')}`).toEqual([])

    /**
     * 一个外部请求都不许有。
     * vad-web 和 ort 找不到本地资源时会退去 CDN（jsdelivr/unpkg），
     * 那在装好的应用里必挂：CSP 不允许外部来源，离线更是直接完蛋。
     */
    expect(w.external, `出现了非本地请求（很可能退去了 CDN）：\n${w.external.join('\n')}`).toEqual(
      [],
    )

    await shoot(window, 'packaged-vad')
  })

  /**
   * 「`/vad/` 这个绝对路径为什么在打包后仍然成立」——把理由钉死成断言。
   *
   * 成立的**唯一**原因是渲染进程经本地 http 伺服（renderer-server.ts），
   * 于是 `/vad/x` 解析成 `http://127.0.0.1:PORT/vad/x`。
   * 哪天有人把它换回 `loadFile`，`/vad/` 会指向**磁盘根目录**，
   * 模型和 worklet 直接 404 —— 而所有假播放器的用例照样全绿。
   * （同一个换法还会让真实 YouTube 报错误码 153，那条由 packaging.spec 盯着。）
   */
  test('模型与 wasm 都从本地 http 伺服取到，不是 file://', async ({ window }) => {
    const w = await watch(window)
    await armAutoShadow(window)

    const joined = w.local.join('\n')
    expect(joined, '没看到 VAD 模型请求').toMatch(/\/vad\/silero_vad_v5\.onnx/)
    expect(joined, '没看到 ort 的 wasm 请求').toMatch(/ort-wasm-simd-threaded.*\.wasm/)

    // 两个都必须是 http://127.0.0.1 —— 有一个是 file:// 就说明加载路径退回去了
    for (const u of w.local) expect(u).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
  })

  /**
   * `.wasm` 的 Content-Type 必须是 `application/wasm`。
   *
   * 这条**只有打包后成立**：dev 下是 Vite 在伺服，MIME 一直是对的；
   * 打包后由我们自己那个 renderer-server 决定，漏了映射就落到
   * `application/octet-stream`，`instantiateStreaming` 拒绝编译、
   * 退到慢路重新解析 14 MB，只在控制台留一句没人看的警告。
   */
  test('伺服 wasm 时给的是 application/wasm', async ({ window }) => {
    const types = new Map<string, string>()
    window.on('response', (r) => {
      const u = r.url()
      if (/\.(wasm|onnx)$/.test(u)) types.set(u, r.headers()['content-type'] ?? '')
    })

    await armAutoShadow(window)

    const wasm = [...types].filter(([u]) => u.endsWith('.wasm'))
    expect(wasm.length, '压根没请求过 wasm').toBeGreaterThan(0)
    for (const [u, type] of wasm) {
      expect(type, `${u} 的 Content-Type 不对`).toBe('application/wasm')
    }
  })

  /**
   * 麦克风的开关跟着状态机走。
   *
   * 这条不验模型判得准不准（那要真人说话），只验**播放时不在听**——
   * 而那正是"把视频自己的声音当成用户在跟读"那类问题的源头。
   */
  test('播放时不监听，停在句末才开始听，手动继续之后立刻不听了', async ({ window }) => {
    await armAutoShadow(window)

    const bar = window.locator('[data-testid="shadow-bar"]')
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')

    // 从第一句开始播，跳到它快结束的地方，等它自己停下来
    const first = window.getByTestId('sentence').first()
    const endMs = Number(await first.getAttribute('data-end-ms'))
    await first.click()

    const seek = window.getByTestId('seek')
    const step = Number((await seek.getAttribute('step')) ?? 1)
    await seek.fill(String(Math.max(0, Math.floor((endMs - 1500) / step) * step)))

    await expect(bar).toHaveAttribute('data-vad-phase', 'wait_speech', { timeout: 30_000 })
    await expect(window.getByTestId('auto-shadow-state')).toContainText('等你开口')

    // 手动继续：VAD 必须立刻交还控制权
    await window.getByTestId('shadow-continue').click()
    await expect(bar).toHaveAttribute('data-vad-phase', 'idle')
  })

  /** 参数存在 settings 表里，打包后读写的是同一条链路 */
  test('自动跟读的设置在打包版里存得住', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('vad-enabled').click()
    await window.getByTestId('vad-silenceMs').fill('1500')

    await expect(window.getByTestId('vad-settings')).toHaveAttribute('data-silence-ms', '1500')

    const { readDb } = await import('./fixtures')
    const rows = readDb(userDataDir, (db) =>
      db.prepare("SELECT key, value FROM settings WHERE key LIKE 'shadow.vad.%'").all(),
    ) as Array<{ key: string; value: string }>

    const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]))
    expect(stored['shadow.vad.enabled']).toBe('1')
    expect(stored['shadow.vad.silenceMs']).toBe('1500')
  })
})

test.describe('拿不到麦克风时', () => {
  /**
   * 降级（TDD §3.6）在**打包产物**里也要成立。
   *
   * 这条不用合成麦克风：把 `getUserMedia` 换成必然 reject 的替身，
   * 走的是 engine → store → 界面这条我们自己的链路。
   * （不拿"关掉 Electron 权限"当开关：实测有假设备时主进程那个
   * handler 根本不被调用，用例会**永远绿**——比没有更糟。）
   */
  test('降级为手动并明确提示，跟读照常能用', async ({ window }) => {
    await loadVideo(window, URL)
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()

    await window.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(Object.assign(new Error('denied by test'), { name: 'NotAllowedError' }))
    })

    await window.getByTestId('shadow-toggle').click()
    await window.getByTestId('auto-shadow-toggle').click()

    await expect(window.getByTestId('vad-error')).toContainText('已切换为手动')
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute(
      'data-vad-status',
      'unavailable',
    )

    // 跟读体验退回 v0，一个字不差
    await window.getByTestId('sentence').first().click()
    await window.getByTestId('shadow-continue').click()
    await expect(window.locator('[data-testid="shadow-bar"]')).toHaveAttribute('data-index', '1')
  })
})

/**
 * asar 的文件索引。
 *
 * 格式是「pickle 头 + JSON 索引 + 文件内容顺序拼接」：
 * 偏移 12 的那个 uint32 是 JSON 的长度，JSON 从偏移 16 开始。
 * 不能靠"切前 200 KB 再搜字符串"——这个索引本身就有几百 KB，
 * 切到哪儿全凭运气，断言会时真时假。
 */
function asarIndex(appDir: string): { json: string; files: Set<string> } {
  const asar = join(appDir, 'Contents/Resources/app.asar')
  expect(statSync(asar).size, 'app.asar 是空的').toBeGreaterThan(0)

  const buf = readFileSync(asar)
  const size = buf.readUInt32LE(12)
  const json = buf.subarray(16, 16 + size).toString('utf8')

  const files = new Set<string>()
  const walk = (node: Record<string, unknown>, prefix: string) => {
    const entries = (node.files ?? {}) as Record<string, Record<string, unknown>>
    for (const [name, child] of Object.entries(entries)) {
      const path = `${prefix}/${name}`
      files.add(path)
      if (child.files) walk(child, path)
    }
  }
  walk(JSON.parse(json) as Record<string, unknown>, '')

  return { json, files }
}

/**
 * 产物里不该有的东西。
 *
 * `tests/e2e/vad-build.spec.ts` 扫的是 `out/`，这里扫的是**真正装到机器上的那个
 * asar**——中间还隔着 electron-builder 的 files 过滤、asar 打包两道工序。
 */
test.describe('打包产物里的残留', () => {
  const forbidden = [
    // 开发构建才有的测试缝：能从 window 上往渲染进程塞音频流，是个安全面
    '__vadTestStream',
    // M4 那个「VAD 冒烟（临时）」区块的 testid
    'vad-spike',
  ]

  test('搜不到测试缝和 M4 的临时开关', () => {
    const { appDir } = findPackagedApp()
    // 这一条要搜**全部内容**（代码在文件体里，不在索引里），所以整个读进来
    const blob = readFileSync(join(appDir, 'Contents/Resources/app.asar'), 'latin1')

    const leaked = forbidden.filter((s) => blob.includes(s))
    expect(leaked, `这些不该出现在正式产物里：${leaked.join(', ')}`).toEqual([])
  })

  /**
   * 两个 VAD 包整个被排除在 asar 之外（省 146 MB，见 electron-builder.yml）。
   *
   * 为什么值得一条用例：它们是 dependencies，任何人加一行依赖、
   * 或者哪天 electron-builder 改了 files 的默认行为，都会把这 146 MB 悄悄装回来——
   * 而唯一的症状是"安装包怎么又胖了"，没人会立刻联想到这里。
   */
  test('onnxruntime-web / vad-web 的源码不进包（只带构建产出的那两个文件）', () => {
    const { appDir } = findPackagedApp()
    const { json, files } = asarIndex(appDir)

    expect(json, '整个 onnxruntime-web 又被打进包了（+139 MB）').not.toContain(
      'onnxruntime-web',
    )
    expect(json, '整个 @ricky0123/vad-web 又被打进包了（+6.6 MB）').not.toContain('ricky0123')

    // 但真正要用的那两个必须在——不然排除得太狠，运行时直接 404
    expect(files).toContain('/out/renderer/vad/silero_vad_v5.onnx')
    expect(files).toContain('/out/renderer/vad/vad.worklet.bundle.min.js')
    expect(
      [...files].some((f) => /^\/out\/renderer\/assets\/ort-wasm-.*\.wasm$/.test(f)),
      'ort 的 wasm 没进包',
    ).toBe(true)
  })
})
