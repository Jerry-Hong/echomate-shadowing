import Database from 'better-sqlite3'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDb } from '../../electron/main/services/db'
import { openReadonly } from '../../scripts/userdata-report.ts'

/**
 * 只读核对脚本（`scripts/inspect-userdata.mjs` + `userdata-report.ts`，v2.1-M7-3，TDD §10.7）。
 *
 * 这个脚本在 ⑱ 要**直接跑在 Xixi 的真实库上**，所以这里钉的头一件事是
 * 「**一个字节都不写**」：每条读库的用例都在前后给整个目录拍快照（文件清单 + 每个文件的
 * sha256 + 修改时间），两次必须完全一样。另一件是「**写入会失败**」——快照相等证明这一次没写，
 * 写入失败证明它**写不了**（换成可写打开时，只 SELECT 的话快照可能照样相等）。
 *
 * ⚠️ 库全在 mkdtemp 里、用应用自己的 `openDb` 造（WAL 模式、真表结构）；
 * 目录名**带空格**，因为真实目录 `Application Support` 就带空格，而 `node:sqlite` 走的是 URI。
 */

let base: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'shadow-inspect-')))
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

/** 目录快照：文件名 → sha256 + mtime + 大小。文件多一个少一个也算变了 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of readdirSync(dir).sort()) {
    const p = join(dir, f)
    const st = statSync(p)
    const sha = st.isFile() ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'dir'
    out[f] = `${sha} ${st.mtimeMs} ${st.size}`
  }
  return out
}

const SECRET = '只给模型看的自我介绍，不该出现在终端里'

/** 造一个「像真的」库，返回造完之后（关库之后）的期望值 */
function seedDb(dir: string): { keys: string[] } {
  mkdirSync(dir, { recursive: true })
  const db = openDb(join(dir, 'shadow.db'))
  const now = Date.now()
  const addVocab = db.prepare(
    "INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES (?, 'word', '{}', ?)",
  )
  for (const t of ['alpha', 'beta', 'gamma']) addVocab.run(t, now)
  const ids = (db.prepare('SELECT id FROM vocab_items ORDER BY id').all() as { id: number }[]).map((r) => r.id)
  const addReview = db.prepare('INSERT INTO review_state (vocab_id, due_at) VALUES (?, ?)')
  addReview.run(ids[0], now)
  addReview.run(ids[1], now)
  const addDay = db.prepare('INSERT INTO study_days (day, ms, updated_at) VALUES (?, ?, ?)')
  addDay.run('2026-12-01', 600_000, now)
  addDay.run('2026-12-02', 1_200_000, now)
  db.prepare(
    "INSERT INTO recordings (video_id, unit_index, file, bytes, duration_ms, start_ms, end_ms, text, created_at) VALUES ('vid', 0, 'vid/0.wav', 10, 1000, 0, 1000, 'hi', ?)",
  ).run(now)
  const setKv = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
  setKv.run('study.timer.goalMs', '1800000')
  setKv.run('llm.model', 'gpt-4o')
  setKv.run('migration.v21.purged', '1')
  setKv.run('lookup.aboutMe', SECRET)
  const keys = (db.prepare('SELECT key FROM settings ORDER BY key').all() as { key: string }[]).map((r) => r.key)
  db.close()
  return { keys }
}

const ENTRY = join(import.meta.dirname, '..', '..', 'scripts', 'inspect-userdata.mjs')

/** 走真的命令行。带死线（协作规则 6）；TMPDIR 指到本条用例自己的目录，好检查 --via-copy 的副本删干净了 */
function run(args: string[], tmp: string): { status: number; stdout: string; stderr: string } {
  mkdirSync(tmp, { recursive: true })
  try {
    const stdout = execFileSync(process.execPath, [ENTRY, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 20_000,
      killSignal: 'SIGKILL',
      env: { ...process.env, TMPDIR: tmp },
    })
    return { status: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number | null; stdout?: string; stderr?: string }
    return { status: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

describe('Node 版本检查（node:sqlite 要 Node 24+）', () => {
  it('旧版本 → 一句中文：要几、现在是几；不往下走', async () => {
    const mod = await import(pathToFileURL(ENTRY).href)
    expect(mod.nodeSqliteProblem('22.12.0')).toContain('需要 Node 24 或以上')
    expect(mod.nodeSqliteProblem('v22.12.0')).toContain('当前是 v22.12.0')
    expect(mod.nodeSqliteProblem('24.0.0')).toBeNull()
    expect(mod.nodeSqliteProblem('v26.1.0')).toBeNull()

    const out: string[] = []
    const err: string[] = []
    const dir = join(base, 'user data')
    seedDb(dir)
    const code = await mod.main({
      argv: ['--dir', dir],
      nodeVersion: '20.11.1',
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
    })
    expect(code).toBe(1)
    expect(err.join('\n')).toContain('当前是 v20.11.1')
    expect(out).toEqual([])
  })

  it('够新 → 照常核对（阳性对照：同一个 main，只换版本号）', async () => {
    const mod = await import(pathToFileURL(ENTRY).href)
    const out: string[] = []
    const dir = join(base, 'user data')
    seedDb(dir)
    const code = await mod.main({
      argv: ['--dir', dir],
      nodeVersion: '24.0.0',
      out: (l: string) => out.push(l),
      err: () => {},
    })
    expect(code).toBe(0)
    expect(out.join('\n')).toContain('vocab_items     3')
  })
})

describe('只读打开：写不了，也不留任何文件', () => {
  it('INSERT / CREATE TABLE 都失败；目录前后快照一致', () => {
    const dir = join(base, 'user data')
    seedDb(dir)
    const before = snapshot(dir)

    const db = openReadonly(join(dir, 'shadow.db'))
    try {
      expect(() => db.exec("INSERT INTO settings (key, value) VALUES ('x', 'y')")).toThrow(/readonly/)
      expect(() => db.exec('CREATE TABLE z (a)')).toThrow(/readonly/)
      // 打开着的时候也没有 -shm / -wal（immutable）
      expect(readdirSync(dir).sort()).toEqual(['shadow.db'])
    } finally {
      db.close()
    }
    expect(snapshot(dir)).toEqual(before)
  })

  it('库不存在 → 打不开，也不会新建一个空库', () => {
    const dir = join(base, 'empty dir')
    mkdirSync(dir)
    expect(() => openReadonly(join(dir, 'shadow.db'))).toThrow()
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('inspect-userdata.mjs 的命令行', () => {
  it('打印各项数字；settings 只列键名，值只给 goalMs / 模型 / 升级标记；目录一个字节没动', () => {
    const dir = join(base, 'user data')
    const { keys } = seedDb(dir)
    const before = snapshot(dir)

    const r = run(['--dir', dir], join(base, 'tmp'))
    expect(r.status).toBe(0)
    const o = r.stdout
    expect(o).toContain('只读：mode=ro, immutable=1')
    expect(o).toContain('vocab_items     3')
    expect(o).toContain('review_state    2')
    expect(o).toContain('study_days      2 天，合计 1800000 ms（0 小时 30 分）')
    expect(o).toContain('recordings      1')
    expect(o).toContain(`settings        ${keys.length} 条（只列键名）`)
    for (const k of keys) expect(o).toContain(`    - ${k}`)
    expect(o).toContain('study.timer.goalMs = 1800000')
    expect(o).toContain('llm.model = gpt-4o')
    expect(o).toContain('migration.v21.purged = 1')
    // 别的值一个都不打印
    expect(o).not.toContain(SECRET)

    expect(snapshot(dir)).toEqual(before)
  })

  it('没有升级标记 / 没有模型 → 说「没有这一行」', () => {
    const dir = join(base, 'user data')
    mkdirSync(dir)
    const db = openDb(join(dir, 'shadow.db'))
    db.close()
    const r = run(['--dir', dir], join(base, 'tmp'))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('migration.v21.purged = （没有这一行）')
    expect(r.stdout).toContain('llm.model = （没有这一行）')
  })

  it('表不在 → 如实说「没有这张表」，不建表（不跑迁移）', () => {
    const dir = join(base, 'old db')
    mkdirSync(dir)
    const raw = new Database(join(dir, 'shadow.db'))
    raw.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('a', 'b')")
    raw.close()
    const before = snapshot(dir)

    const r = run(['--dir', dir], join(base, 'tmp'))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('vocab_items     （没有这张表）')
    expect(r.stdout).toContain('study_days      （没有这张表）')
    expect(r.stdout).toContain('settings        1 条')
    expect(snapshot(dir)).toEqual(before)
  })

  it('没有 shadow.db → exit 1，也不新建', () => {
    const dir = join(base, 'nothing here')
    mkdirSync(dir)
    const r = run(['--dir', dir], join(base, 'tmp'))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('找不到')
    expect(readdirSync(dir)).toEqual([])
  })

  it('不给 --dir → exit 1 + 用法', () => {
    const r = run([], join(base, 'tmp'))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('用法')
  })
})

/**
 * 「应用还开着」的样子：主文件 + 一个**有内容**的 `-wal`。
 * 造法：写库的连接还开着时把三个文件复制走（关库会把 -wal 合并掉、删掉）。
 */
function seedWithLiveWal(dir: string): void {
  const live = join(base, 'live')
  mkdirSync(live)
  seedDb(live)
  const w = openDb(join(live, 'shadow.db'))
  w.pragma('wal_checkpoint(TRUNCATE)')
  // 这几行只在 -wal 里
  const now = Date.now()
  w.prepare("INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('delta', 'word', '{}', ?)").run(now)
  w.prepare("INSERT INTO vocab_items (term, kind, card_json, created_at) VALUES ('epsilon', 'word', '{}', ?)").run(now)
  w.prepare("INSERT INTO study_days (day, ms, updated_at) VALUES ('2026-12-03', 60000, ?)").run(now)
  mkdirSync(dir, { recursive: true })
  for (const f of ['shadow.db', 'shadow.db-wal', 'shadow.db-shm']) copyFileSync(join(live, f), join(dir, f))
  w.close()
}

describe('有 -wal 时：默认拒绝，--via-copy 在副本上读', () => {
  it('默认拒绝：提示先完全退出应用，并说可以用 --via-copy；目录不动', () => {
    const dir = join(base, 'user data')
    seedWithLiveWal(dir)
    const before = snapshot(dir)

    const r = run(['--dir', dir], join(base, 'tmp'))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('先完全退出应用')
    expect(r.stderr).toContain('--via-copy')
    expect(r.stdout).not.toContain('vocab_items')
    expect(snapshot(dir)).toEqual(before)
  })

  it('--via-copy：数字包含 -wal 里的内容；原目录所有文件的 sha 和修改时间都不变；临时副本删干净', () => {
    const dir = join(base, 'user data')
    seedWithLiveWal(dir)
    const before = snapshot(dir)
    expect(Object.keys(before)).toEqual(['shadow.db', 'shadow.db-shm', 'shadow.db-wal'])

    // 哨兵：只拿主文件（不带 -wal）读，是旧数字——证明 -wal 里真有主文件没有的行，
    // 否则下面「包含 -wal 的内容」那句什么都没证
    const mainOnly = join(base, 'main only')
    mkdirSync(mainOnly)
    copyFileSync(join(dir, 'shadow.db'), join(mainOnly, 'shadow.db'))
    const s = run(['--dir', mainOnly], join(base, 'tmp0'))
    expect(s.status).toBe(0)
    expect(s.stdout).toContain('vocab_items     3')
    expect(s.stdout).toContain('study_days      2 天')

    const tmp = join(base, 'tmp')
    const r = run(['--dir', dir, '--via-copy'], tmp)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('--via-copy')
    expect(r.stdout).toContain('vocab_items     5')
    expect(r.stdout).toContain('study_days      3 天，合计 1860000 ms')

    expect(snapshot(dir)).toEqual(before)
    expect(readdirSync(tmp)).toEqual([])
  })

  it('--via-copy 在没有 -wal 的库上也照常（数字和默认方式一致）', () => {
    const dir = join(base, 'user data')
    seedDb(dir)
    const before = snapshot(dir)
    const a = run(['--dir', dir], join(base, 'tmp1'))
    const b = run(['--dir', dir, '--via-copy'], join(base, 'tmp2'))
    expect(b.status).toBe(0)
    const body = (o: string): string => o.split('\n').slice(1).join('\n')
    expect(body(b.stdout)).toBe(body(a.stdout))
    expect(snapshot(dir)).toEqual(before)
  })
})
