/**
 * 真调脚本的本机 key 文件（v2.1-M4-7，Xixi 2026-11-25 定）。
 *
 * ## 为什么有它
 *
 * ⑰ 探针原来的规矩是「key 只在运行时输入」。M4-7 的对比真调要跑好几趟，
 * 每趟都去翻 key 来贴太累，所以允许**本机一个固定文件**存它：
 * `~/.echomate-dev/llm.env`，里面一行 `SHADOW_LLM_API_KEY=sk-…`。
 *
 * ## 为什么是这个位置，不是仓库里的 `.env`
 *
 * 仓库是 Claude Code 的工作目录，一条 `cat` / `source .env` 就会让 key 原样进对话记录。
 * 放在仓库外面（和 `dev:tmp:keep` 的 `~/.echomate-dev/userdata` 同一个父目录），
 * 再加 `.claude/settings.local.json` 里的 deny 规则——**这只是护栏，不是滴水不漏**，
 * 和钥匙串那种"读之前必须弹框"不是一个强度（Xixi 知情后选的）。
 *
 * ## 这里守住的几件事
 *
 * - **永不打印 key**：返回值里的说明（`detail`）只写路径和原因，一个字的文件内容都不带。
 * - **权限不是 600 就不用**（同 ssh 对私钥的做法）：别的用户读得到的文件不当作 key 来源，
 *   退回运行时输入，并告诉你怎么修。
 * - **只认 `SHADOW_LLM_API_KEY` 这一个名字**（和 `.env.example` 同名），不读 shell 的环境变量。
 * - 不是 TTY 的进程里调用方根本走不到这里（探针的 TTY 闸在前面），所以 Claude Code 跑不了真调。
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const KEY_FILE = join(homedir(), '.echomate-dev', 'llm.env')
export const KEY_NAME = 'SHADOW_LLM_API_KEY'

export type KeyFileResult =
  | { ok: true; key: string }
  | { ok: false; reason: 'missing' | 'not-file' | 'too-open' | 'no-entry'; detail: string }

const LINE = /^\s*(?:export\s+)?SHADOW_LLM_API_KEY\s*=\s*(.*)$/

/** 取出一行的值：去引号；没加引号时去掉行尾 ` # 注释`。不认识的写法一律当空 */
function valueOf(raw: string): string {
  let v = raw.trim()
  const q = v[0]
  if ((q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)) return v.slice(1, -1).trim()
  v = v.replace(/\s+#.*$/, '')
  return v.trim()
}

/** 读 key 文件。`path` 只给用例用；正式调用一律是 `KEY_FILE` */
export function readKeyFile(path: string = KEY_FILE): KeyFileResult {
  let st
  try {
    st = statSync(path)
  } catch {
    return { ok: false, reason: 'missing', detail: `${path} 不存在` }
  }
  if (!st.isFile()) return { ok: false, reason: 'not-file', detail: `${path} 不是普通文件` }

  const mode = st.mode & 0o777
  if ((mode & 0o077) !== 0) {
    return {
      ok: false,
      reason: 'too-open',
      detail: `${path} 的权限是 ${mode.toString(8)}，别人也读得到；先跑 chmod 600 ${path}`,
    }
  }

  for (const line of readFileSync(path, 'utf8').split(/\r\n|\n|\r/)) {
    const m = LINE.exec(line)
    if (!m) continue
    const key = valueOf(m[1])
    if (key) return { ok: true, key }
  }
  return { ok: false, reason: 'no-entry', detail: `${path} 里没有非空的 ${KEY_NAME}=… 这一行` }
}
