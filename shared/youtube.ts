/**
 * YouTube URL 处理。主进程（抓字幕）和渲染进程（播放）都要用，所以放 shared。
 */

/** 从 URL 解析 videoId；解析不出来返回 null，由调用方转成 BAD_URL 错误 */
export function parseVideoId(url: string): string | null {
  try {
    const u = new URL(url.trim())
    if (u.hostname === 'youtu.be') {
      const id = u.pathname.slice(1)
      return /^[\w-]{11}$/.test(id) ? id : null
    }
    if (/(^|\.)youtube\.com$/.test(u.hostname)) {
      const v = u.searchParams.get('v')
      if (v && /^[\w-]{11}$/.test(v)) return v
      const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/)
      if (m) return m[1]
    }
    return null
  } catch {
    return null
  }
}

/**
 * 从 URL 里取出起播时间（?t=90 / ?t=1m30s / youtu.be/xxx?t=90）。
 * 没有就返回 0。
 */
export function parseStartMs(url: string): number {
  try {
    const t = new URL(url.trim()).searchParams.get('t')
    if (!t) return 0
    if (/^\d+$/.test(t)) return Number(t) * 1000
    const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/)
    if (!m || (!m[1] && !m[2] && !m[3])) return 0
    const [, h, min, s] = m
    return (Number(h ?? 0) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0)) * 1000
  } catch {
    return 0
  }
}

/** 毫秒 → "m:ss" / "h:mm:ss"，用于播放进度显示 */
export function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0
  const total = Math.floor(ms / 1000)
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const h = Math.floor(total / 3600)
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/**
 * 本地日期，`YYYY-MM-DD`（v2-M2 视频库的"最后打开日期"）。
 *
 * 刻意用**本地**年月日逐段拼，不用 `toISOString().slice(0, 10)`——
 * 后者是 UTC，在中国时区会让"今天晚上八点打开的"显示成今天，
 * 而"今天凌晨六点打开的"也显示成今天，但"今天早上七点"会变成昨天。
 * 日期错一天这种事，用户只会以为列表记错了。
 *
 * 不做"今天 / 昨天"这类相对说法：那属于文案打磨，留给 M5。
 */
export function formatDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
