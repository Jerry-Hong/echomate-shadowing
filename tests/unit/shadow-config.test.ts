import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SHADOW_CONFIG,
  isDefaultShadowConfig,
  sanitizeShadowConfig,
  shadowSignature,
  SEG_RULE_VERSION,
  SHADOW_LIMITS,
} from '@shared/shadow-config'

describe('sanitizeShadowConfig', () => {
  it('什么都没存时给默认值', () => {
    expect(sanitizeShadowConfig({})).toEqual(DEFAULT_SHADOW_CONFIG)
  })

  it('数字字符串照收——settings 表里存的就是字符串', () => {
    expect(sanitizeShadowConfig({ pauseMs: '800' })).toEqual({ pauseMs: 800 })
  })

  /**
   * 这一组是整个模块存在的理由。
   * 这些值全都能靠手改 settings 表、旧版本残留、或者一个空输入框进到这里，
   * 而它们造成的后果（断句碎成一地 / 整段不断句）在界面上没有任何报错。
   */
  it.each([
    ['null', null],
    ['空字符串', ''],
    ['非数字', 'abc'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['undefined', undefined],
  ])('脏数据（%s）回落到默认，而不是 0', (_label, bad) => {
    expect(sanitizeShadowConfig({ pauseMs: bad })).toEqual(
      DEFAULT_SHADOW_CONFIG,
    )
  })

  it('超出范围的钳到上下限，不是丢弃', () => {
    expect(sanitizeShadowConfig({ pauseMs: -999 })).toEqual({ pauseMs: SHADOW_LIMITS.pauseMs.min })
    expect(sanitizeShadowConfig({ pauseMs: 99_999 })).toEqual({ pauseMs: SHADOW_LIMITS.pauseMs.max })
  })

  it('小数取整——半毫秒没有意义', () => {
    expect(sanitizeShadowConfig({ pauseMs: 507.5 }).pauseMs).toBe(508)
  })

  it('默认值本身落在自己的上下限之内', () => {
    for (const k of ['pauseMs'] as const) {
      expect(DEFAULT_SHADOW_CONFIG[k]).toBeGreaterThanOrEqual(SHADOW_LIMITS[k].min)
      expect(DEFAULT_SHADOW_CONFIG[k]).toBeLessThanOrEqual(SHADOW_LIMITS[k].max)
    }
  })
})

describe('shadowSignature', () => {
  it('同一份参数指纹相同，改一个字段就变', () => {
    const a = shadowSignature(DEFAULT_SHADOW_CONFIG)
    expect(shadowSignature({ ...DEFAULT_SHADOW_CONFIG })).toBe(a)
    expect(shadowSignature({ pauseMs: 900 })).not.toBe(a)
  })

  /**
   * 指纹必须建立在**清洗后**的值上。
   * 否则 maxWords: NaN 和 maxWords: 16 会算出两个不同的指纹，
   * 而它们实际跑的是同一套参数——每次打开老视频都会"重新断句"一遍，
   * 白算一次，而且看起来像是设置在反复变。
   */
  it('清洗后等价的两份参数，指纹也相同', () => {
    expect(shadowSignature({ pauseMs: NaN } as never)).toBe(shadowSignature(DEFAULT_SHADOW_CONFIG))
  })

  /**
   * 这一组盯着 M8 之后栽过的那个坑：指纹只含三个可调参数，于是
   * **改算法不改参数** 时指纹纹丝不动——已经打开过的视频永远命中旧断句。
   * 真机上表现为"代码修了、测试全绿、界面没变"，最费时间的一类问题。
   */
  it('指纹里含断句算法版本号', () => {
    expect(shadowSignature(DEFAULT_SHADOW_CONFIG)).toContain(SEG_RULE_VERSION)
    expect(shadowSignature(DEFAULT_SHADOW_CONFIG).startsWith(`${SEG_RULE_VERSION}:`)).toBe(true)
  })

  it('版本号一变，指纹必须跟着变（否则老视频不会重切）', () => {
    const sig = shadowSignature(DEFAULT_SHADOW_CONFIG)
    // 模拟"改了断句逻辑、把版本号 +1"
    const bumped = sig.replace(new RegExp(`^${SEG_RULE_VERSION}:`), 'v999:')

    expect(bumped).not.toBe(sig)
    // 指纹不一致 → captions-service 的 upgradeCached 会用库里的 cues 重切一次
    expect(bumped.split(':').slice(1)).toEqual(sig.split(':').slice(1))
  })

  /**
   * 每次改断句规则都要 +1，否则老视频读的还是旧算法切好的单元。
   * 这条把"改了规则忘了 +1"钉住：只要还是 v2，说明 v1 规则扶正那次漏了。
   */
  it('断句统一成单一路径后版本至少到 v5', () => {
    const n = Number(SEG_RULE_VERSION.replace(/^v/, ''))
    expect(Number.isFinite(n)).toBe(true)
    expect(n).toBeGreaterThanOrEqual(5)
  })

  it('参数相同但版本不同时，不能被当成同一份缓存', () => {
    const a = `v4:500`
    const b = shadowSignature(DEFAULT_SHADOW_CONFIG)
    // v4 是统一成单一路径之前的版本号；同样的参数必须算出不同的指纹，
    // 否则老视频读到的还是旧算法切好的单元
    expect(b).not.toBe(a)
  })

  it('isDefaultShadowConfig 认得出默认值', () => {
    expect(isDefaultShadowConfig(DEFAULT_SHADOW_CONFIG)).toBe(true)
    expect(isDefaultShadowConfig({ pauseMs: 900 })).toBe(false)
  })
})

