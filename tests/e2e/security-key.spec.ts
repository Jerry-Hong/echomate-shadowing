import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './fixtures'

/**
 * API key 的三条安全红线（TDD §10 最后一行），对着**真实的 safeStorage**验。
 *
 * 单元测试里注入的是假密码器，验的是策略；这里验的是真机行为：
 * 走 macOS 钥匙串加密、落在真实的 userData 目录、经过真实的 IPC 往返。
 * 「替身不发真实请求，请求形状就验不到」——密钥这条链路同理。
 *
 *   1. 不入库：shadow.db（含 WAL）里搜不到 key 的任何字节
 *   2. 不进日志：主进程 stdout/stderr 里搜不到
 *   3. 不回显：settings:get / settings:save 的返回值里搜不到
 */

const KEY = 'sk-e2e-donotleak-8a7f6e5d4c3b2a1900'

/** 把目录下所有文件当二进制读出来，逐个搜。搜 utf8 和 utf16 两种编码 */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name)
      if (entry.isDirectory()) {
        walk(p)
        continue
      }
      const buf = readFileSync(p)
      if (
        buf.includes(Buffer.from(needle, 'utf8')) ||
        buf.includes(Buffer.from(needle, 'utf16le'))
      ) {
        hits.push(p)
      }
    }
  }
  walk(dir)
  return hits
}

test.describe('API key 安全红线', () => {
  test('存进去之后：不入库、不进日志、不回显', async ({ window, app, userDataDir }) => {
    // 主进程的输出从现在开始全部接住。key 是待会儿才发过去的，不会漏掉。
    const logs: string[] = []
    const proc = app.process()
    proc.stdout?.on('data', (c: Buffer) => logs.push(c.toString()))
    proc.stderr?.on('data', (c: Buffer) => logs.push(c.toString()))

    await window.getByTestId('settings-open').click()
    await window.getByTestId('preset-DeepSeek').click()
    await window.getByTestId('api-key-input').fill(KEY)
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')

    // 真的存下来了——不然下面三条全是空转，还全绿
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')
    const keyFile = join(userDataDir, 'llm-key.bin')
    expect(existsSync(keyFile)).toBe(true)

    // ── 1. 不入库 ──────────────────────────────────────────────────
    // 不只查 settings 表：整个 userData 目录里除了那个密钥文件本身，
    // 哪儿都不许出现。数据库有 WAL、有 journal，只 SELECT 是查不干净的。
    const leaks = filesContaining(userDataDir, KEY)
    expect(leaks).toEqual([])

    // ── 2. 密钥文件本身是密文，且只有当前用户能读 ─────────────────
    const raw = readFileSync(keyFile)
    expect(raw.includes(Buffer.from(KEY, 'utf8'))).toBe(false)
    expect(raw.length).toBeGreaterThan(0)
    expect((statSync(keyFile).mode & 0o777).toString(8)).toBe('600')

    // ── 3. 不回显：IPC 回来的东西里不含 key ───────────────────────
    const roundTrip = await window.evaluate(async () => ({
      get: await globalThis.window.api.getSettings(),
      // 不带 apiKey 字段 = 不动已存的 key，返回的仍然是完整的配置视图
      save: await globalThis.window.api.saveSettings({
        provider: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
      }),
    }))
    expect(JSON.stringify(roundTrip)).not.toContain(KEY)
    expect(JSON.stringify(roundTrip)).not.toContain('sk-')
    // 但"配过了"这件事必须说得出来，否则界面没法提示
    expect(roundTrip.get.ok && roundTrip.get.settings.keySource).toBe('stored')

    // 渲染进程全局也不该有 key 的影子（比如某次顺手挂到 window 上调试）
    const inRenderer = await window.evaluate((k) => JSON.stringify(Object.keys(window)).includes(k), KEY)
    expect(inRenderer).toBe(false)

    // ── 4. 不进日志 ───────────────────────────────────────────────
    expect(logs.join('\n')).not.toContain(KEY)
  })

  test('清除 key：文件真的没了，界面回到「未配置」', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('api-key-input').fill(KEY)
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')

    await window.getByTestId('settings-clear-key').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'none')

    expect(existsSync(join(userDataDir, 'llm-key.bin'))).toBe(false)
    expect(filesContaining(userDataDir, KEY)).toEqual([])
  })

  /**
   * 「留空 = 不动已存的 key」。
   * 不区分的话，用户回设置页改个模型名就会把 key 悄悄清掉，
   * 下次查词报「还没配 API key」，而他明明配过。
   */
  test('改模型名但 key 输入框留空时，已存的 key 不受影响', async ({ window, userDataDir }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('api-key-input').fill(KEY)
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')

    const before = readFileSync(join(userDataDir, 'llm-key.bin'))

    await window.getByTestId('model-input').fill('deepseek-reasoner')
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('settings-message')).toHaveAttribute('data-ok', 'true')

    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')
    expect(readFileSync(join(userDataDir, 'llm-key.bin')).equals(before)).toBe(true)
  })

  /**
   * 重启之后 key 还在——safeStorage 解密用的是钥匙串里那把，
   * 不是进程内存里的什么东西。这条不验的话，"存住了"可能只是
   * 同一个进程里的假象。
   */
  test('重启应用后 key 仍然可用（真的走了钥匙串，不是内存里存着）', async ({
    window,
    app,
    userDataDir,
  }) => {
    await window.getByTestId('settings-open').click()
    await window.getByTestId('api-key-input').fill(KEY)
    await window.getByTestId('settings-save').click()
    await expect(window.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')
    await app.close()

    const { _electron } = await import('@playwright/test')
    const env = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    )
    const again = await _electron.launch({
      args: ['.'],
      cwd: process.cwd(),
      env: { ...env, SHADOW_USER_DATA: userDataDir, SHADOW_FAKE_PLAYER: '1', NODE_ENV: 'test' },
    })
    try {
      const w = await again.firstWindow()
      await w.waitForLoadState('domcontentloaded')
      await w.getByTestId('settings-open').click()
      await expect(w.getByTestId('key-status')).toHaveAttribute('data-source', 'stored')
      // 依然只说"配过了"，依然不回显
      const view = await w.evaluate(() => globalThis.window.api.getSettings())
      expect(JSON.stringify(view)).not.toContain(KEY)
    } finally {
      await again.close()
    }
  })
})
