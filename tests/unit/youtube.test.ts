import { describe, expect, it } from 'vitest'
import { formatDate, formatTime, parseStartMs, parseVideoId } from '@shared/youtube'

describe('parseVideoId', () => {
  it.each([
    ['https://www.youtube.com/watch?v=UF8uR6Z6KLc', 'UF8uR6Z6KLc'],
    ['https://youtube.com/watch?v=UF8uR6Z6KLc&t=30s', 'UF8uR6Z6KLc'],
    ['https://m.youtube.com/watch?v=UF8uR6Z6KLc', 'UF8uR6Z6KLc'],
    ['https://youtu.be/UF8uR6Z6KLc', 'UF8uR6Z6KLc'],
    ['https://youtu.be/UF8uR6Z6KLc?t=42', 'UF8uR6Z6KLc'],
    ['https://www.youtube.com/shorts/UF8uR6Z6KLc', 'UF8uR6Z6KLc'],
    ['https://www.youtube.com/embed/UF8uR6Z6KLc', 'UF8uR6Z6KLc'],
    ['https://www.youtube.com/live/UF8uR6Z6KLc', 'UF8uR6Z6KLc'],
    // 粘贴时很容易带上首尾空白
    ['  https://www.youtube.com/watch?v=UF8uR6Z6KLc  ', 'UF8uR6Z6KLc'],
  ])('解析 %s', (url, id) => {
    expect(parseVideoId(url)).toBe(id)
  })

  it.each([
    'https://vimeo.com/12345',
    'https://www.youtube.com/watch?v=short',
    'https://notyoutube.com/watch?v=UF8uR6Z6KLc',
    'not a url',
    '',
  ])('拒绝非法输入 %s', (url) => {
    expect(parseVideoId(url)).toBeNull()
  })
})

describe('parseStartMs', () => {
  it.each([
    ['https://youtu.be/UF8uR6Z6KLc?t=90', 90_000],
    ['https://www.youtube.com/watch?v=UF8uR6Z6KLc&t=90s', 90_000],
    ['https://www.youtube.com/watch?v=UF8uR6Z6KLc&t=1m30s', 90_000],
    ['https://www.youtube.com/watch?v=UF8uR6Z6KLc&t=1h2m3s', 3_723_000],
    // 没有 t 参数就从头播
    ['https://www.youtube.com/watch?v=UF8uR6Z6KLc', 0],
    ['https://www.youtube.com/watch?v=UF8uR6Z6KLc&t=abc', 0],
    ['not a url', 0],
  ])('%s → %ims', (url, ms) => {
    expect(parseStartMs(url)).toBe(ms)
  })
})

describe('formatTime', () => {
  it.each([
    [0, '0:00'],
    [5_000, '0:05'],
    [65_000, '1:05'],
    [212_000, '3:32'],
    [3_600_000, '1:00:00'],
    [3_723_000, '1:02:03'],
  ])('%ims → %s', (ms, text) => {
    expect(formatTime(ms)).toBe(text)
  })

  it('非法输入退化成 0:00 而不是 NaN:NaN', () => {
    expect(formatTime(Number.NaN)).toBe('0:00')
    expect(formatTime(-1)).toBe('0:00')
    expect(formatTime(Number.POSITIVE_INFINITY)).toBe('0:00')
  })

  /**
   * 一小时那个边界（v2-M3 §5.3 用它显示今天累计）。
   *
   * 学习时长会真的跨过一小时，而播放时长很少——所以这条边界以前没被钉过。
   * 分钟数**不许溢出到 60 以上**：`65:30` 这种读起来像"六十五分半"，
   * 而它其实是一小时五分半。
   */
  it.each([
    [3_599_000, '59:59'],
    [3_599_999, '59:59'],
    [3_600_000, '1:00:00'],
    [3_930_000, '1:05:30'],
    [36_000_000, '10:00:00'],
  ])('%ims → %s（跨一小时的边界）', (ms, text) => {
    expect(formatTime(ms)).toBe(text)
  })

  /**
   * 分钟段和秒段**永远 < 60**，不会出现 `65:30` 或 `1:05:75`。
   * 一分钟一跳地走满 24 小时，每一跳都查一遍。
   */
  it('分钟段和秒段永远不超过 59', () => {
    for (let ms = 0; ms < 24 * 60 * 60_000; ms += 60_000 - 1) {
      const parts = formatTime(ms).split(':').map(Number)
      // 超过一小时必须是三段（h:mm:ss），否则分钟段就会溢出到 60 以上
      expect(parts.length, `${ms} → ${formatTime(ms)}`).toBe(ms >= 3_600_000 ? 3 : 2)
      // 末两段（分、秒）都得在 0~59
      for (const seg of parts.slice(-2)) {
        expect(seg, `${ms} → ${formatTime(ms)}`).toBeLessThan(60)
      }
    }
  })
})

describe('formatDate', () => {
  /**
   * 用**本地**时间逐段拼，不是 `toISOString().slice(0, 10)`。
   *
   * 这条断言用本地时间自己构造预期值，所以在任何时区都成立——
   * 写死 '2026-10-09' 的话，在 UTC 以东的机器上过了午夜就会红，
   * 而那是测试的问题、不是代码的问题。
   */
  it('按本地年月日格式化，不被时区错一天', () => {
    const d = new Date(2026, 9, 9, 23, 30) // 本地时间 2026-10-09 23:30
    expect(formatDate(d.getTime())).toBe('2026-10-09')

    // 同一时刻的 UTC 日期可能已经是 10-10 了。真出现这种情况时，
    // 这条断言保证我们显示的仍然是用户所在时区看到的那一天。
    const utcDay = d.toISOString().slice(0, 10)
    if (utcDay !== '2026-10-09') expect(formatDate(d.getTime())).not.toBe(utcDay)
  })

  it('月和日补到两位', () => {
    expect(formatDate(new Date(2026, 0, 5).getTime())).toBe('2026-01-05')
  })

  /** 老库里 last_opened_at 可能是 NULL，读到这一层会变成 0 / NaN */
  it('没有时间时给空字符串，不显示 1970 年', () => {
    expect(formatDate(0)).toBe('')
    expect(formatDate(Number.NaN)).toBe('')
    expect(formatDate(-1)).toBe('')
  })
})
