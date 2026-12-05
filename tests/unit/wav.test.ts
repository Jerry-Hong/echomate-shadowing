import { describe, expect, it } from 'vitest'
import { encodeWav, wavDurationMs, WAV_SAMPLE_RATE } from '@shared/wav'

/**
 * WAV 编码与**多片段拼接**（v2-M4 §6.2 / §6.4，第 1 步）。
 *
 * 这里刻意**不用 encodeWav 自己去读回**产物，而是拿 DataView 按 RIFF 规范
 * 一个字段一个字段地解。用同一段代码写又读，头部写错了两边会一起错——
 * 而"文件存下来了、列表里也有、点开没声音"是最难查的那种失败：
 * 浏览器对坏头的 WAV 只会静静地 readyState=0，不报任何错。
 */

/** 按 RIFF 规范独立解一遍，只取我们关心的那几个字段 */
function parse(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (offset: number) =>
    String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(offset + i)))

  const dataBytes = view.getUint32(40, true)
  const samples: number[] = []
  for (let offset = 44; offset < 44 + dataBytes; offset += 2) {
    samples.push(view.getInt16(offset, true))
  }

  return {
    riff: tag(0),
    riffSize: view.getUint32(4, true),
    wave: tag(8),
    fmt: tag(12),
    fmtSize: view.getUint32(16, true),
    format: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bitsPerSample: view.getUint16(34, true),
    data: tag(36),
    dataBytes,
    samples,
  }
}

describe('encodeWav', () => {
  it('头部就是 16kHz / 单声道 / 16-bit 的 PCM，长度字段和实际字节对得上', () => {
    const wav = encodeWav([new Float32Array(8)])
    expect(wav).not.toBeNull()

    const w = parse(wav!)
    expect(w.riff).toBe('RIFF')
    expect(w.wave).toBe('WAVE')
    expect(w.fmt).toBe('fmt ')
    expect(w.data).toBe('data')
    expect(w.fmtSize).toBe(16)
    expect(w.format).toBe(1) // 无压缩 PCM
    expect(w.channels).toBe(1)
    expect(w.sampleRate).toBe(WAV_SAMPLE_RATE)
    expect(w.byteRate).toBe(WAV_SAMPLE_RATE * 2)
    expect(w.blockAlign).toBe(2)
    expect(w.bitsPerSample).toBe(16)

    // 8 个采样 = 16 字节数据；整文件 = 44 + 16；RIFF 块长度 = 整文件 - 8
    expect(w.dataBytes).toBe(16)
    expect(wav!.length).toBe(44 + 16)
    expect(w.riffSize).toBe(wav!.length - 8)
  })

  /**
   * 一句跟读可能有好几段（§6.2）。顺序错了的后果很具体：
   * 回听时听到的是"读完的后半句 + 前半句"，而时长、字节数全都对得上，
   * 任何长度断言都抓不到它。所以这里按**值**验顺序。
   */
  it('多片段按数组顺序拼接，一个采样都不丢、不重排', () => {
    const a = Float32Array.from([1, 0.5])
    const b = Float32Array.from([-0.5])
    const c = Float32Array.from([0, -1])

    const w = parse(encodeWav([a, b, c])!)

    expect(w.samples).toHaveLength(5)
    expect(w.samples).toEqual([0x7fff, Math.round(0.5 * 0x7fff), Math.round(-0.5 * 0x8000), 0, -0x8000])
  })

  /**
   * ⚠️ 越过 ±1 的样本必须先钳位。不钳的话 `setInt16` 按 16 位截断，
   * 一个 +1.01 的峰值会变成一个**负数**——听起来是"啪"一声爆音，
   * 而波形和时长都看不出异常。
   */
  it('越过 ±1 的样本被钳住，不会溢出成反相', () => {
    const w = parse(encodeWav([Float32Array.from([1.5, -1.5, 2, -3])])!)
    expect(w.samples).toEqual([0x7fff, -0x8000, 0x7fff, -0x8000])
    // 关键是符号没翻：每个都还在它本来那一侧
    expect(w.samples[0]).toBeGreaterThan(0)
    expect(w.samples[1]).toBeLessThan(0)
  })

  /**
   * 一个字节都没有时给 null，而不是一个 44 字节的空 WAV。
   * 空 WAV 存得下、列得出、点开没声音——用户只会以为录音坏了。
   */
  it('没有任何采样时返回 null（空片段、空数组都算）', () => {
    expect(encodeWav([])).toBeNull()
    expect(encodeWav([new Float32Array(0)])).toBeNull()
    expect(encodeWav([new Float32Array(0), new Float32Array(0)])).toBeNull()
  })

  it('采样率可以换，头里写的就是传进去的那个', () => {
    expect(parse(encodeWav([new Float32Array(4)], 48_000)!).sampleRate).toBe(48_000)
  })
})

describe('wavDurationMs', () => {
  it('按采样率算总时长，多片段相加', () => {
    expect(wavDurationMs([new Float32Array(WAV_SAMPLE_RATE)])).toBe(1000)
    expect(wavDurationMs([new Float32Array(8000), new Float32Array(8000)])).toBe(1000)
    expect(wavDurationMs([])).toBe(0)
  })
})
