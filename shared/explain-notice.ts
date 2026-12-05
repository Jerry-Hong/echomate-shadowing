import type { AiExplainOrigin } from './types'

/**
 * 讲解卡片上那几句**生成出来的提示文字**（v2.1-M3-4，TDD §6.7）。
 *
 * ## 为什么要单独一个纯函数文件
 *
 * 记忆点：**界面文案的缺陷断言抓不到**——空白会被归一化，没人正面看过的
 * 那行字怎么写都绿。所以这里的每条规则都做成纯函数，用例逐条钉死，
 * 组件只负责把返回值摆到屏幕上。
 *
 * ⚠️ 纯函数绿了**不等于接线对了**：组件有没有真的调它、调的时机对不对，
 * 只有 e2e + 截图看得见（§2.4）。两边都要有。
 */

/** 原句最多显示多少字。整句讲解时原句本身可能有一两百字，占掉半张卡片 */
export const MAX_CONTEXT_CHARS = 60

/** 多久没有新分片就告诉用户"还在等"。30s 是 `STREAM_STALL_MS`（那时才算失败） */
export const STALL_NOTICE_MS = 8_000

/**
 * 把原句截到能一眼读完的长度。
 *
 * ⚠️ **不在词中间切**：`graduat…` 看着像出了 bug。
 * 切点往前退到最后一个空格——但只在退得不太多时（否则一句长单词的德语式
 * 文本会被砍成一小截）。中文没有空格，退不动就直接硬切，这是对的。
 */
export function truncateContext(raw: string, max = MAX_CONTEXT_CHARS): string {
  const s = raw.replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s

  const head = s.slice(0, max)
  const lastSpace = head.lastIndexOf(' ')
  // 退回去的那一刀不能把内容砍掉一半以上，不然还不如硬切
  const cut = lastSpace >= max * 0.6 ? head.slice(0, lastSpace) : head
  return `${cut.trimEnd()}…`
}

/**
 * 「这段讲解来自视频《XXX》中的这句：……」那一句。
 *
 * `null` = **不显示**。三种情况下都不该显示：
 *   · 刚生成的（`origin` 为 null）；
 *   · 命中的就是**当前这个视频**生成的那篇（Xixi 2026-11-06 定：
 *     同一个视频里反复查同一个词是最常见的情形，每次都提示一句"来自视频《当前这个》"
 *     纯属噪音，还会让人以为哪里不对）；
 *   · ——没有第三种，上面两条就是全部。
 *
 * ⚠️ 来源是**搜索框**时（`videoId` 为空）文案是「这段讲解来自搜索」，
 * 不能写成"来自视频《》"（Xixi 2026-11-06 定）。书名号里空着那一版
 * 不报错、照常显示，看上去像数据坏了。
 *
 * @param currentVideoId 现在正在看的视频；在搜索框里查词时是 null。
 *   ⚠️ 当前没有视频、而讲解来自某个视频时**要显示**：那确实是"别处来的"。
 */
export function originNotice(
  origin: AiExplainOrigin | null,
  currentVideoId: string | null,
): { text: string; quote: string | null } | null {
  if (!origin) return null
  if (origin.videoId && origin.videoId === currentVideoId) return null

  if (!origin.videoId) {
    // 搜索框里查的词没有"所在的那一句"，所以不带原句
    return { text: '这段讲解来自搜索。', quote: null }
  }

  // 视频可能已经被删掉/改名了，标题是单独存的一份，但也可能当初就没有
  const where = origin.videoTitle
    ? `这段讲解来自视频《${origin.videoTitle}》`
    : '这段讲解来自另一个视频'

  const quote = origin.context?.trim() ? truncateContext(origin.context) : null
  return quote ? { text: `${where}中的这句：`, quote } : { text: `${where}。`, quote: null }
}

/**
 * 「还在等供应商回应（已 12 秒）」——§14 那条风险的正面出口。
 *
 * ⚠️ 判据是**离上一片多久**，不是"开始了多久"：一直在稳定吐字的流
 * 跑两分钟也很正常，那不叫卡住。（和 `stallGuard` 同一个口径，§6.2。）
 *
 * `null` = 什么都不说。8 秒以内就提示的话，每一次正常解词都会闪一下这句话，
 * 于是它真正该出现的时候没人会当回事。
 */
export function stallNotice(msSinceLastChunk: number): string | null {
  if (!Number.isFinite(msSinceLastChunk) || msSinceLastChunk < STALL_NOTICE_MS) return null
  return `还在等供应商回应（已 ${Math.floor(msSinceLastChunk / 1000)} 秒）`
}

/**
 * 首片前后那句等待提示，带上**语气**（v2.1-M4-7）。
 *
 *   · 主进程说了"推理型模型在想"（`thinking`）、**还一个字没出来** →「模型还在思考（已 X 秒）」，中性；
 *     推理型模型首片要 5~25 秒是常态（M4-7 第二轮：terra 中位 15.9s），用橙色提醒会让每次解词都像出了状况；
 *   · 其余照旧 `stallNotice`（「还在等供应商回应」，橙色）——包括推理型模型**已经开始写之后**又停住。
 * 门槛都是 `STALL_NOTICE_MS`（8 秒），口径同 `stallNotice`：离上一片多久，不是开始了多久。
 */
export function waitNotice(
  msSinceLastChunk: number,
  state: { thinking: boolean; hasText: boolean },
): { text: string; tone: 'thinking' | 'waiting' } | null {
  if (!Number.isFinite(msSinceLastChunk) || msSinceLastChunk < STALL_NOTICE_MS) return null
  if (state.thinking && !state.hasText) {
    return { text: `模型还在思考（已 ${Math.floor(msSinceLastChunk / 1000)} 秒）`, tone: 'thinking' }
  }
  const text = stallNotice(msSinceLastChunk)
  return text ? { text, tone: 'waiting' } : null
}

/** 讲解正文切成"要不要加粗"的若干段 */
export interface BoldSeg {
  bold: boolean
  text: string
}

/**
 * 把 `**粗体**` 切出来。**流到一半的标记不许露出来。**
 *
 * ## 为什么要专门处理半截标记（Xixi 2026-11-06 看截图 24 发现的）
 *
 * 分片是按字数切的，`**按场景分**` 很容易被切成 `…\n\n**按` + `场景分**…`。
 * 第一版用一条"成对匹配"的正则去 split：配不上对的那个 `**` 原样留在普通段里，
 * 于是屏幕上**真的出现了 `**按`**——每生成一个小标题闪一次。
 * 不报错、不影响最终结果，纯粹难看，而且只有盯着中间态才看得见。
 *
 * 规则：
 *   · 每遇到一个 `**` 就翻转一次"加粗"，所以**落单的开标记会让后面那截直接加粗**
 *     ——它本来就要变粗的，提前粗掉比先露出 `**` 再跳一下好；
 *   · 结尾那个**孤零零的 `*`** 也要吃掉：那是 `**` 被从中间切开的另一半。
 *
 * ⚠️ 代价说清楚：正文里真想打两个星号会被当成标记。M3 的讲解是占位内容，
 * M4 换真骨架时如果需要原样星号，这里要跟着改（§7.1）。
 */
export function splitBold(raw: string): BoldSeg[] {
  // 结尾落单的那个 `*`：`**` 被分片从中间切开的另一半。前面是 `*` 的不算（那是完整标记）
  let rest = raw.replace(/(^|[^*])\*$/, '$1')
  const out: BoldSeg[] = []
  let bold = false

  for (let i = rest.indexOf('**'); i >= 0; i = rest.indexOf('**')) {
    out.push({ bold, text: rest.slice(0, i) })
    rest = rest.slice(i + 2)
    bold = !bold
  }
  out.push({ bold, text: rest })
  return out.filter((s) => s.text !== '')
}
