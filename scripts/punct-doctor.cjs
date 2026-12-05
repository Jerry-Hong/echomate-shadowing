/**
 * 用**应用里存的那把 key** 跑补标点排查。
 *
 *   npm run punct:doctor
 *
 * key 是 Electron safeStorage 加密存在 userData 里的（macOS 走钥匙串），
 * 普通 node 脚本解不开——所以这个脚本必须跑在 Electron 里。
 *
 * ⚠️ key 只做两件事：从钥匙串解出来、塞进子进程的环境变量。
 * **绝不打印、绝不写盘**。日志里出现 key 比不做这个工具更糟。
 */
const { app, safeStorage } = require('electron')
const { spawn } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

const ROOT = resolve(__dirname, '..')

/**
 * ⚠️ 必须在 whenReady 之前把应用名设成和正式启动时一致。
 *
 * 直接 `electron <脚本>` 跑时，Electron 的默认应用名是 "Electron"，于是
 *   - userData 指到 .../Application Support/Electron（不是应用真正的目录）
 *   - macOS 钥匙串里找的是 "Electron Safe Storage"（不是应用那一条）
 * 两样都错，结果就是"key 没找到"——而用户明明在设置页填过。
 */
app.setName(require(join(ROOT, 'package.json')).name)

app.whenReady().then(() => {
  const userData = app.getPath('userData')
  const keyFile = join(userData, 'llm-key.bin')

  let key = null
  if (existsSync(keyFile) && safeStorage.isEncryptionAvailable()) {
    try {
      const plain = safeStorage.decryptString(readFileSync(keyFile))
      key = plain.trim() ? plain.trim() : null
    } catch {
      // 解不开就当没配（换了机器 / 钥匙串变了）。这里绝不能把异常内容打出来。
      key = null
    }
  }

  // 设置页里填的 provider / baseUrl / model 存在 settings 表里，一并读出来。
  // 环境变量没设时它们才是真正生效的那份配置。
  const settings = readSettings(join(userData, 'shadow.db'))

  console.log(`[punct-doctor] userData: ${userData}`)
  console.log(`[punct-doctor] key: ${key ? '已从本机安全存储解出' : '没找到（先在设置页填一次）'}`)
  console.log(
    `[punct-doctor] 配置: provider=${settings['llm.provider'] ?? '(未设)'} model=${settings['llm.model'] ?? '(未设)'} baseUrl=${settings['llm.baseUrl'] ?? '(未设)'}`,
  )

  const env = { ...process.env, SMOKE: '1' }
  if (key) env.SHADOW_LLM_API_KEY = key
  if (settings['llm.provider']) env.SHADOW_LLM_PROVIDER = settings['llm.provider']
  if (settings['llm.baseUrl']) env.SHADOW_LLM_BASE_URL = settings['llm.baseUrl']
  if (settings['llm.model']) env.SHADOW_LLM_MODEL = settings['llm.model']
  // 排查真实供应商时绝不能撞上假供应商
  delete env.SHADOW_FAKE_LLM

  const child = spawn(
    'npx',
    ['vitest', 'run', '--config', 'vitest.smoke.config.ts', 'tests/smoke/punctuation-doctor.test.ts'],
    { cwd: ROOT, env, stdio: 'inherit' },
  )
  child.on('close', (code) => app.exit(code ?? 1))
})

function readSettings(dbPath) {
  if (!existsSync(dbPath)) return {}
  try {
    const Database = require('better-sqlite3')
    const db = new Database(dbPath, { readonly: true })
    try {
      const rows = db.prepare('SELECT key, value FROM settings').all()
      return Object.fromEntries(rows.map((r) => [r.key, r.value]))
    } finally {
      db.close()
    }
  } catch {
    return {}
  }
}
