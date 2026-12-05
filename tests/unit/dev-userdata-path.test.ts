import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MARKER_FILE,
  containsRealUserData,
  defaultDevUserData,
  devUserDataProblem,
  expandUserPath,
  looksLikeRealUserData,
  pickDevUserData,
  realUserData,
} from '../../scripts/dev-userdata-path.ts'

/**
 * `dev:tmp` 的目录闸（v2.1-M4-0，TDD §3.0 / 协作规则 3）。
 *
 * 为什么每条都要有正面用例：这几个判断管的是一个 `rm -rf` 的参数。
 * M4-0 之前目录是写死的，`--reset` 最坏也只删掉系统临时目录下那一个；
 * 放开 `--dir` 之后，**判断错一次的代价是用户的真实数据**。
 *
 * 记忆点：没人正面验过的那一步，删了也不会红。所以判断全在纯函数里，
 * 这里逐条钉死；脚本本身只负责把返回值变成一句拒绝 + `exit(1)`
 * （那一层由底下那组 spawn 用例盯着——⚠️ 纯函数绿不等于接线对，§2.4）。
 */

const HOME = '/Users/someone'

describe('认得出真实数据目录', () => {
  it('真实 userData 本身', () => {
    expect(looksLikeRealUserData(realUserData(HOME))).toBe(true)
  })

  it('真实 userData 里面的子目录', () => {
    expect(looksLikeRealUserData(join(realUserData(HOME), 'recordings'))).toBe(true)
  })

  it('名字沾边的普通目录不该被误拦', () => {
    // 按路径分段比对而不是 includes，否则临时目录只要名字沾边就用不了了
    expect(looksLikeRealUserData('/tmp/my-youtube-shadow-reading-copy/nope')).toBe(false)
    expect(looksLikeRealUserData('/tmp/youtube-shadow-reading-backup')).toBe(false)
  })

  it('同名目录但不在 Application Support 底下，不算', () => {
    expect(looksLikeRealUserData('/tmp/Other/youtube-shadow-reading')).toBe(false)
  })
})

/**
 * ⚠️ 这一组是 `--dir` **新带来的**风险，上面那组盖不住：
 * `~/Library/Application Support` 本身不长得像真实目录，但 `--reset` 会把它
 * 整个删掉，真实库跟着一起走。
 */
describe('认得出"套着真实数据目录"的祖先', () => {
  it('Application Support 整个目录', () => {
    const dir = join(HOME, 'Library', 'Application Support')
    expect(looksLikeRealUserData(dir)).toBe(false)
    expect(containsRealUserData(dir, HOME)).toBe(true)
  })

  it('主目录、Library 同样算套着', () => {
    expect(containsRealUserData(HOME, HOME)).toBe(true)
    expect(containsRealUserData(join(HOME, 'Library'), HOME)).toBe(true)
  })

  it('真实目录自己也算（两条闸都该拦住它）', () => {
    expect(containsRealUserData(realUserData(HOME), HOME)).toBe(true)
  })

  it('旁边的目录不算', () => {
    expect(containsRealUserData(join(HOME, 'Documents'), HOME)).toBe(false)
    // 前缀像但不是同一段：Application Support2 不该被当成祖先
    expect(containsRealUserData(join(HOME, 'Library', 'Application Support2'), HOME)).toBe(false)
  })
})

describe('拒绝理由', () => {
  it('真实目录 → 说"真实数据目录"', () => {
    expect(devUserDataProblem(realUserData(HOME), HOME)).toContain('真实数据目录')
  })

  it('套着真实目录 → 说"套着"，不说成"就是真实目录"', () => {
    const problem = devUserDataProblem(join(HOME, 'Library', 'Application Support'), HOME)
    // 两条说的不是同一件事；混成一句用户不知道该改什么
    expect(problem).toContain('套着')
  })

  /*
    ⚠️ `/` 和主目录都**套着**真实目录，所以它们撞的是上面那条，不是"太靠上"。
    两条都拒绝，但理由不该漂：说"太靠上"会让人以为换个深一点的路径就行了。
  */
  it('/ 和主目录：拒绝，理由是套着真实目录', () => {
    expect(devUserDataProblem('/', HOME)).toContain('套着')
    expect(devUserDataProblem(HOME, HOME)).toContain('套着')
  })

  it('只有一层、又没套着真实目录的绝对路径，才是"太靠上"', () => {
    expect(devUserDataProblem('/tmp', HOME)).toContain('太靠上')
  })

  it('正常的临时目录放行', () => {
    expect(devUserDataProblem('/tmp/echomate-dev-userdata', HOME)).toBeNull()
    expect(devUserDataProblem(join(HOME, '.echomate-dev', 'userdata'), HOME)).toBeNull()
  })

  it('dev:tmp:keep 和默认目录都放行（它们是实际会用的那两个）', () => {
    // 这两条是阳性对照：闸收得太紧的话，推荐的命令自己先跑不起来
    expect(devUserDataProblem(defaultDevUserData('/var/folders/ab/T'), HOME)).toBeNull()
    expect(devUserDataProblem(expandUserPath('~/.echomate-dev/userdata', HOME), HOME)).toBeNull()
  })
})

describe('路径展开', () => {
  it('~ 和 ~/ 换成主目录', () => {
    // `SHADOW_DEV_USER_DATA=~/x` 带引号时会原样传进来一个字面量 ~；
    // 不展开的表现是在**仓库里**建出一个叫 ~ 的目录
    expect(expandUserPath('~', HOME)).toBe(HOME)
    expect(expandUserPath('~/.echomate-dev/userdata', HOME)).toBe(
      join(HOME, '.echomate-dev', 'userdata'),
    )
  })

  it('中间的 ~ 不动（那是个普通目录名）', () => {
    expect(expandUserPath('/tmp/a~b/c', HOME)).toBe('/tmp/a~b/c')
  })

  it('两头的空白不算', () => {
    expect(expandUserPath('  ~/x  ', HOME)).toBe(join(HOME, 'x'))
  })
})

describe('目录从哪来', () => {
  const env = { SHADOW_DEV_USER_DATA: '/tmp/from-env' }

  it('--dir 优先于环境变量', () => {
    const got = pickDevUserData({ argv: ['--dir', '/tmp/from-flag'], env, home: HOME })
    expect(got).toEqual({ dir: '/tmp/from-flag', from: 'flag' })
  })

  it('没有 --dir 时用环境变量', () => {
    expect(pickDevUserData({ argv: [], env, home: HOME })).toEqual({
      dir: '/tmp/from-env',
      from: 'env',
    })
  })

  it('都没有时用默认临时目录', () => {
    const got = pickDevUserData({ argv: [], env: {}, home: HOME, tmp: '/var/folders/ab/T' })
    expect(got).toEqual({ dir: '/var/folders/ab/T/echomate-dev-userdata', from: 'default' })
  })

  it('--dir 和别的参数一起给也认得出来', () => {
    const got = pickDevUserData({
      argv: ['--seed-only', '--dir', '/tmp/x/y', '--reset'],
      env: {},
      home: HOME,
    })
    expect(got.dir).toBe('/tmp/x/y')
  })

  /*
    ⚠️ **报错，不退回默认值。** 退回去的表现是"我指定了目录，它却还在用临时目录"：
    key 和「关于我」每轮都要重填，而用户只会以为复用根本没做（§2.4 的那一类）。
  */
  it('--dir 后面没跟路径时报错，不悄悄退回默认值', () => {
    expect(() => pickDevUserData({ argv: ['--dir'], env, home: HOME })).toThrow('--dir')
    expect(() => pickDevUserData({ argv: ['--dir', '--reset'], env, home: HOME })).toThrow('--dir')
  })

  it('环境变量是空串时当没给', () => {
    const got = pickDevUserData({
      argv: [],
      env: { SHADOW_DEV_USER_DATA: '   ' },
      home: HOME,
      tmp: '/var/folders/ab/T',
    })
    expect(got.from).toBe('default')
  })
})

/**
 * ⚠️ 上面全是纯函数：**绿了只证明判断对，不证明脚本真的调了它**（§2.4）。
 * 这一组用 spawn 走真的命令行，沿用 `seed-dev-db-guard.test.ts` 的办法。
 *
 * 都是**被拒绝**的路径，所以 electron 一次都不会被启动。
 */
const ROOT = join(import.meta.dirname, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'dev-tmp.mjs')

/**
 * ⚠️⚠️ **`timeout` 不是摆设。**
 *
 * 这些用例走的都是"应该被拒绝"的路径，而被拒绝 = 脚本在启动 electron **之前**
 * 就 `exit(1)` 了。闸一旦被改坏，脚本会继续往下走、真的 `npx electron-vite dev`
 * 起一个应用——`execFileSync` 没有超时的话整条测试**挂死**而不是变红
 * （2026-11-07 做破坏验证时真的挂了一次，等于那一轮什么都没验到）。
 *
 * 所以这里给死线：超时按失败算，`status` 不会是 0。
 */
function run(args: string[]): { status: number; stderr: string } {
  try {
    execFileSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    })
    return { status: 0, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stderr?: string }
    return { status: err.status ?? -1, stderr: err.stderr ?? '' }
  }
}

describe('dev-tmp 的命令行接线', () => {
  it('--dir 指向真实数据目录时拒绝执行', () => {
    const { status, stderr } = run([
      '--dir',
      '/Users/someone/Library/Application Support/youtube-shadow-reading',
      // ⚠️ `--seed-only` 只为"闸被改坏时别真起一个 electron"：
      // 这三条本来都在启动之前就该被拒绝（见 run() 头上那段）
      '--seed-only',
    ])
    expect(status).toBe(1)
    expect(stderr).toContain('拒绝执行')
    expect(stderr).toContain('真实数据目录')
  })

  it('--dir 套着真实数据目录时拒绝执行', () => {
    // ⚠️ 这一条用**本机真实的**主目录：套没套着是跟机器有关的判断
    const { status, stderr } = run([
      '--dir',
      join(process.env.HOME ?? '', 'Library'),
      '--seed-only',
    ])
    expect(status).toBe(1)
    expect(stderr).toContain('套着')
  })

  it('--dir 后面没跟路径时拒绝执行', () => {
    const { status, stderr } = run(['--dir', '--seed-only'])
    expect(status).toBe(1)
    expect(stderr).toContain('--dir')
  })
})

/**
 * `--reset` 的通行证：**只敢删自己建过的目录**（里面有 `MARKER_FILE`）。
 *
 * 这是 `--dir` 带来的另一个新风险：`--reset --dir ~/Documents` 的后果是
 * 一整个 Documents 没了，而黑名单挡不住它（挡得住的只有"我想到的那几个"）。
 */
describe('--reset 只删自己建过的目录', () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'shadow-devtmp-'))
  })
  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('非空、又没有记号文件 → 拒绝，而且一个文件都不许删', () => {
    const dir = join(base, 'somebodys-folder')
    mkdirSync(dir, { recursive: true })
    const precious = join(dir, 'precious.txt')
    writeFileSync(precious, '别删我')

    const { status, stderr } = run(['--dir', dir, '--reset', '--seed-only'])
    expect(status).toBe(1)
    expect(stderr).toContain('拒绝 --reset')
    // 阳性对照：拒绝之后文件还在（只报错不删，才算拦住了）
    expect(execFileSync('cat', [precious], { encoding: 'utf8' })).toBe('别删我')
  })

  it('带着记号文件 → 放行', () => {
    const dir = join(base, 'mine')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, MARKER_FILE), '')
    writeFileSync(join(dir, 'shadow.db'), 'old')

    const { status, stderr } = run(['--dir', dir, '--reset', '--seed-only'])
    expect(stderr).not.toContain('拒绝')
    expect(status).toBe(0)
  })

  it('空目录 → 放行（那是第一次跑的样子）', () => {
    const dir = join(base, 'empty')
    mkdirSync(dir, { recursive: true })

    const { status, stderr } = run(['--dir', dir, '--reset', '--seed-only'])
    expect(stderr).not.toContain('拒绝')
    expect(status).toBe(0)
  })
})
