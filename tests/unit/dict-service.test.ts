import { describe, expect, it } from 'vitest'
import { MAX_LOOKUP_CHARS } from '@shared/lookup'
import { createDictService } from '../../electron/main/services/dict-service'
import { LocalDictionarySource, createDictionarySource } from '../../electron/main/services/dictionary'

/**
 * 本地词典的业务层与音标来源（v2.1-M2-3，TDD §5.6 / §5.4）。
 *
 * ## 这一组最要紧的两条
 *
 * 1. **词典不在时整条链路不许挂掉。** `openLocalDict` 本来就是"找不到返回 null 不抛"，
 *    但在 M2-3 之前**没人正面验过**——而"查词卡片整个打不开"是最坏的那种失败。
 * 2. **`triedPaths` 真的给得出来。** 词典不在时界面要能说出去哪儿找过了，
 *    否则那条提示没法操作（#53：空洞本身不会报警）。
 */

const REAL = { cwd: process.cwd(), env: {} }
/** 一个一定不存在的路径，用来验"词典不在"那条路 */
const MISSING = { cwd: '/nowhere-at-all', env: {} }

describe('dict:lookup', () => {
  it('查得到的词给出词条和命中的那一步', () => {
    const svc = createDictService(REAL)
    try {
      const r = svc.lookup('hello')
      expect(r.step).toBe('exact')
      expect(r.entries.length).toBeGreaterThan(0)
      expect(r.entries[0].word).toBe('hello')
      expect(r.entries[0].translation.length).toBeGreaterThan(0)
      expect(r.expandedTo).toBeNull()
    } finally {
      svc.close()
    }
  })

  it('词形还原命中时给的是原型的词条', () => {
    const svc = createDictService(REAL)
    try {
      const r = svc.lookup('went')
      expect(r.step).toBe('lemma')
      expect(r.entries.map((e) => e.word)).toContain('go')
    } finally {
      svc.close()
    }
  })

  it('缩写展开时带上展开式', () => {
    const svc = createDictService(REAL)
    try {
      const r = svc.lookup('gonna')
      expect(r.step).toBe('abbrev')
      expect(r.expandedTo).toBe('going to')
    } finally {
      svc.close()
    }
  })

  /** ⚠️ 查不到是**正常的下一步**，不是错误（§5.3a）。所以是 step: null，不是抛异常 */
  it('查不到时 step 是 null、不抛', () => {
    const svc = createDictService(REAL)
    try {
      const r = svc.lookup('zzzzqq')
      expect(r.step).toBeNull()
      expect(r.entries).toEqual([])
      expect(r.term).toBe('zzzzqq')
    } finally {
      svc.close()
    }
  })

  it('空输入和超长输入都当查不到，不去查库', () => {
    const svc = createDictService(REAL)
    try {
      expect(svc.lookup('   ').step).toBeNull()
      // 和 lookup-service 用同一个上限：两处数字不一样会出现"AI 肯说、词典不肯查"
      expect(svc.lookup('a'.repeat(MAX_LOOKUP_CHARS + 1)).step).toBeNull()
    } finally {
      svc.close()
    }
  })

  it('两端空白和中间多个空格先归一', () => {
    const svc = createDictService(REAL)
    try {
      expect(svc.lookup('  hello  ').term).toBe('hello')
      expect(svc.lookup('  ice   cream ').step).toBe('exact')
    } finally {
      svc.close()
    }
  })

  /** ⚠️⚠️ 词典不在 → 一直返回"查不到"，**绝不抛**。整条查词链路要照常能走 */
  it('词典不在时也能用，只是什么都查不到', () => {
    const svc = createDictService(MISSING)
    try {
      expect(() => svc.lookup('hello')).not.toThrow()
      expect(svc.lookup('hello').step).toBeNull()
      expect(svc.lookup('hello').entries).toEqual([])
    } finally {
      svc.close()
    }
  })
})

describe('dict:status', () => {
  it('词典在时报出路径、条数、档位、钉住的 commit', () => {
    const svc = createDictService(REAL)
    try {
      const s = svc.status()
      expect(s.present).toBe(true)
      if (!s.present) return
      expect(s.path).toContain('dict.db')
      expect(s.entries).toBeGreaterThan(58_000)
      expect(s.lemmaRows).toBeGreaterThan(50_000)
      expect(s.tier).toBe('2')
      expect(s.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
    } finally {
      svc.close()
    }
  })

  /** 没有 triedPaths 的话，"词典不在"这条提示没法操作 */
  it('词典不在时报出去哪儿找过了', () => {
    const svc = createDictService(MISSING)
    try {
      const s = svc.status()
      expect(s.present).toBe(false)
      if (s.present) return
      expect(s.triedPaths.length).toBeGreaterThan(0)
      expect(s.triedPaths.some((p) => p.includes('dict.db'))).toBe(true)
    } finally {
      svc.close()
    }
  })
})

describe('音标来源改成本地词典（§5.4 的 B 保底）', () => {
  it('有音标就给，来源标 ECDICT', async () => {
    const svc = createDictService(REAL)
    try {
      const pron = await new LocalDictionarySource(svc).lookup('hello')
      expect(pron.ipa).toBeTruthy()
      expect(pron.source).toBe('ECDICT')
      // ⚠️ 本地词典只有音标没有音频；真人音频和离线朗读都是 M2-5（§5.4）
      expect(pron.audioUrl).toBeNull()
    } finally {
      svc.close()
    }
  })

  /**
   * ⚠️⚠️ **绝不拿另一个词的音标顶替。**
   *
   * 2026-11-04 看截图抓到的：查 `gonna` 印出展开式里 `going` 的 /ˈgəuiŋ/，
   * 而 gonna 读 /ˈɡɒnə/；查 `went` 会印出 `go` 的 /ɡəu/。
   * 文件头那条红线：释义错了一眼能看出来，**音标错了会被直接读进嘴里**。
   */
  it('词形还原命中时不给音标（went 的音标不是 go 的）', async () => {
    const svc = createDictService(REAL)
    try {
      // 先确认这个词确实是靠还原命中的，否则这条用例在验一个不存在的情形
      expect(svc.lookup('went').step).toBe('lemma')
      const pron = await new LocalDictionarySource(svc).lookup('went')
      expect(pron.ipa, 'went 印出了 go 的音标').toBeNull()
    } finally {
      svc.close()
    }
  })

  it('缩写展开命中时不给音标（gonna 的音标不是 going 的）', async () => {
    const svc = createDictService(REAL)
    try {
      expect(svc.lookup('gonna').step).toBe('abbrev')
      const pron = await new LocalDictionarySource(svc).lookup('gonna')
      expect(pron.ipa, 'gonna 印出了 going 的音标').toBeNull()
    } finally {
      svc.close()
    }
  })

  /** 阳性对照：原样命中时音标照常给，否则上面两条可以靠"永远不给音标"绿掉 */
  it('阳性对照：原样命中时音标照常给', async () => {
    const svc = createDictService(REAL)
    try {
      const pron = await new LocalDictionarySource(svc).lookup('saw')
      expect(pron.ipa).toBeTruthy()
      expect(pron.source).toBe('ECDICT')
    } finally {
      svc.close()
    }
  })

  it('词典里没有这个词 → 空音标，界面显示"词典未收录音标"', async () => {
    const svc = createDictService(REAL)
    try {
      const pron = await new LocalDictionarySource(svc).lookup('zzzzqq')
      expect(pron.ipa).toBeNull()
      expect(pron.source).toBeNull()
    } finally {
      svc.close()
    }
  })

  it('词典不在 → 空音标，不抛', async () => {
    const svc = createDictService(MISSING)
    try {
      await expect(new LocalDictionarySource(svc).lookup('hello')).resolves.toMatchObject({
        ipa: null,
        source: null,
      })
    } finally {
      svc.close()
    }
  })

  /**
   * ⚠️⚠️ **查词的正常路径不许碰网络。**
   *
   * `createDictionarySource` 传了 local 就必须返回本地那个实现。
   * 这条是哨兵：哪天有人把在线词典接回查词主路径，它会红。
   * （在线那条路本身还留着，`tests/smoke/live.test.ts` 偶尔验它还通不通，
   * 而且 M2-5 要从那儿拿 audioUrl。）
   */
  it('传了本地词典就用本地的，不走在线那条路', () => {
    const svc = createDictService(REAL)
    try {
      expect(createDictionarySource({}, svc)).toBeInstanceOf(LocalDictionarySource)
    } finally {
      svc.close()
    }
  })

  it('替身优先于本地词典（离线测试照旧走替身）', () => {
    const svc = createDictService(REAL)
    try {
      expect(createDictionarySource({ SHADOW_FAKE_DICT: '1' }, svc)).not.toBeInstanceOf(
        LocalDictionarySource,
      )
    } finally {
      svc.close()
    }
  })
})
