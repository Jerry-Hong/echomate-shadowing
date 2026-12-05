/**
 * `npm run dev:tmp` —— 用**临时 userData** 跑开发版（v2.1 TDD §3.0，协作规则 3）。
 *
 * 为什么要有它：`npm run dev` 用的是**真实数据目录**
 * （`~/Library/Application Support/youtube-shadow-reading/`，真实的 shadow.db、
 * 录音、学习时长）。它不设 `SHADOW_USER_DATA`，三套测试 fixtures 早就各自隔离了，
 * **只有手动跑 dev 这条路没有** —— 而那是最常跑、最不设防的一条。
 * v2.1 要做「升级清掉旧生词卡」和「清零学习记录」，在真实库上练手一次就没了。
 *
 * 目录**固定**不随机：随机的话每次手动验证都要从零贴链接、重配一遍，没法连着用。
 *
 * ⚠️ **`npm run dev` 的行为一个字没改**，它仍然指向真实库。
 * 改掉它等于把"我就是要看真实数据"这件事的入口也一起没了，
 * 而排查真实数据的问题时那是必要的。规矩靠协作规则 3 约束，不靠改掉工具。
 *
 * ## 哪些东西跨轮留着、哪些会丢（v2.1-M4-0 补，Xixi 2026-11-07 问）
 *
 * 默认目录在系统临时目录下，**重启机器 / `$TMPDIR` 被 macOS 定期清理时会没**
 * （几天不碰就清）。要连着几天来回测，用 `npm run dev:tmp:keep`
 * （`~/.echomate-dev/userdata`，不在临时目录里，也不是真实数据目录）。
 *
 * 只要目录还在，下面两样就**不用重填**：
 *   · **API key** —— `keystore.ts` 把密文落在 **userData 里的 `llm-key.bin`**，
 *     钥匙串里只有解密用的那把钥匙。所以 key **跟着目录走**
 *     （⚠️ 2026-11-07 前这里的注释写的是"从钥匙串读、和 userData 无关"，那是错的）；
 *   · **设置** —— 「关于我」、模型、各种开关都在那个目录的 `shadow.db` 里。
 *
 * `--reset` 会把这两样一起删掉，所以它不是"清一下缓存"，是"从零再来一遍"。
 *
 * 用法：
 *   npm run dev:tmp                      # 默认临时目录；有种子就直接用
 *   npm run dev:tmp:keep                 # 固定目录（~/.echomate-dev/userdata），跨重启留着
 *   npm run dev:tmp -- --dir <path>      # 自己指定目录
 *   SHADOW_DEV_USER_DATA=<path> npm run dev:tmp
 *   npm run dev:tmp -- --reset           # 删掉整个目录重来（key 和设置一起没）
 *   npm run dev:tmp -- --seed-only       # 只种数据，不启动（给脚本和验证用）
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MARKER_FILE, devUserDataProblem, pickDevUserData } from './dev-userdata-path.ts'

const ROOT = join(fileURLToPath(import.meta.url), '..', '..')

const args = process.argv.slice(2)
const reset = args.includes('--reset')
const seedOnly = args.includes('--seed-only')

/** 目录从哪来：`--dir` > `SHADOW_DEV_USER_DATA` > 默认临时目录 */
let USER_DATA
let from
try {
  ;({ dir: USER_DATA, from } = pickDevUserData({ argv: args, env: process.env }))
} catch (e) {
  console.error(`拒绝执行：${e.message}`)
  process.exit(1)
}

/*
  那一道目录闸（`dev-userdata-path.ts`，和种子脚本共用一份）。
  三条分别挡：目标就是真实目录 / 目标套着真实目录 / 目标太靠上。
*/
const problem = devUserDataProblem(USER_DATA)
if (problem) {
  console.error(`拒绝执行：${problem}`)
  console.error(`  ${USER_DATA}`)
  console.error('真要动真实库，请自己动手，不要用这个脚本。')
  process.exit(1)
}

/*
  ⚠️⚠️ **`--reset` 只敢删自己建过的目录。**

  判据是目录里有没有 `MARKER_FILE`。`--dir` 放开之后，`--reset --dir ~/Documents`
  这种手滑的后果是一整个 Documents 没了，而黑名单挡不住它
  （挡得住的只有"我想到的那几个目录"）。空目录照样放行——那是第一次跑的样子。
*/
if (reset && existsSync(USER_DATA)) {
  const entries = readdirSync(USER_DATA)
  if (entries.length > 0 && !entries.includes(MARKER_FILE)) {
    console.error('拒绝 --reset：这个目录不是 dev:tmp 建的（里面没有记号文件），不敢删。')
    console.error(`  ${USER_DATA}`)
    console.error(`  （记号文件：${MARKER_FILE}）`)
    console.error('要用这个目录就先手动清空它，或者换一个空目录。')
    process.exit(1)
  }
  rmSync(USER_DATA, { recursive: true, force: true })
  console.log('已清掉临时目录：', USER_DATA)
}
mkdirSync(USER_DATA, { recursive: true })
// 记号要在种子之前写：种子失败时目录已经建好了，下次 --reset 才认得它
writeFileSync(join(USER_DATA, MARKER_FILE), 'npm run dev:tmp 的临时 userData，可以随便删。\n')

// 种子脚本是 TS，由 node 直接跑（Node 24 自带类型剥离）。
// 它从 electron/main/services/db.ts 拿 schema，所以表结构永远和应用一致。
const seed = spawnSync(process.execPath, [join(ROOT, 'scripts', 'seed-dev-db.ts'), USER_DATA], {
  stdio: 'inherit',
  cwd: ROOT,
})
if (seed.status !== 0) {
  console.error('种子脚本失败，不启动。')
  process.exit(seed.status ?? 1)
}

const WHERE = { flag: '--dir', env: 'SHADOW_DEV_USER_DATA', default: '默认临时目录' }[from]
console.log('')
console.log('  ⚠️  临时数据目录（不是你的真实数据）：')
console.log(`      ${USER_DATA}`)
console.log(`      （来自 ${WHERE}）`)
console.log('      真实数据在 ~/Library/Application Support/youtube-shadow-reading/，本次完全不碰。')
// key 和设置都在这个目录里，所以"这一轮要不要重填"等于"这个目录是不是新的"
console.log('      API key 与设置都存在这个目录里；不加 --reset 的话，下一轮不用重填。')
console.log('')

if (seedOnly) process.exit(0)

/**
 * 除了 SHADOW_USER_DATA **什么都不改**：LLM、词典、播放器全是真身，
 * 所以手动验证看到的行为和 `npm run dev` 一模一样，只有数据换了地方。
 *
 * ⚠️ API key 也**跟着这个目录走**（密文落在 `<userData>/llm-key.bin`，见文件头）：
 * 换一个目录 = 换一份 key 和一份设置，要在设置页重填一次。
 */
const child = spawn('npx', ['electron-vite', 'dev'], {
  stdio: 'inherit',
  cwd: ROOT,
  env: { ...process.env, SHADOW_USER_DATA: USER_DATA },
})
child.on('exit', (code) => process.exit(code ?? 0))
