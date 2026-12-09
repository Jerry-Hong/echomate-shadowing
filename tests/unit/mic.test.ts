import { describe, expect, it } from 'vitest'
import { MIC_LOST_MESSAGE, micFailureMessage, type MicFailureKind } from '@shared/mic'

/**
 * 麦克风拿不到时的文案（v2.2 手动录音）。
 *
 * 这几句话是按下「开始录音」却没录上时用户能看到的全部。说错的代价很具体：
 * 以为录了其实没录，下一次想回听才发现——那时已经补录不了了。
 * 所以每一句都必须说清**原因**、**这一句没录下来**、**下一步**。
 */

const KINDS: MicFailureKind[] = ['permission', 'device', 'init']

describe('micFailureMessage', () => {
  it('三种原因各说各的，不合成一句含糊的', () => {
    expect(micFailureMessage('permission')).toContain('没有麦克风权限')
    expect(micFailureMessage('device')).toContain('没找到可用的麦克风')
    expect(micFailureMessage('init')).toContain('麦克风没能启动')
    expect(new Set(KINDS.map((k) => micFailureMessage(k))).size).toBe(3)
  })

  it('每一句都明说"这一句没有录下来"，并且给出下一步（再按回车）', () => {
    for (const kind of KINDS) {
      const msg = micFailureMessage(kind)
      expect(msg, kind).toContain('这一句没有录下来')
      expect(msg, kind).toContain('回车')
    }
  })

  it('权限被拒时说出去哪儿开', () => {
    expect(micFailureMessage('permission')).toContain('系统设置')
    expect(micFailureMessage('permission')).toContain('麦克风')
  })

  /** 自动跟读已经删掉了：任何一句都不该再提它，也不该说"已切换为手动" */
  it('不再提自动跟读', () => {
    for (const msg of [...KINDS.map((k) => micFailureMessage(k)), MIC_LOST_MESSAGE]) {
      expect(msg).not.toContain('自动跟读')
      expect(msg).not.toContain('切换为手动')
    }
  })

  it('中途断开：说到此为止，并且说已经录到的部分保存了', () => {
    expect(MIC_LOST_MESSAGE).toContain('断开')
    expect(MIC_LOST_MESSAGE).toContain('保存')
  })
})
