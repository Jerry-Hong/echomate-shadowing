import {
  ABOUT_ME_CACHE_NOTE,
  ABOUT_ME_MAX_CHARS,
  ABOUT_ME_PLACEHOLDER,
  ABOUT_ME_PRIVACY,
  aboutMeLength,
} from '@shared/about-me'
import { useEffect, useState } from 'react'

/**
 * 「关于我」（v2.1-M4-4，TDD §7.2 / PRD §9.2）。
 *
 * ## 三句文案都来自 `@shared/about-me`，不在这里手写
 *
 * 隐私说明（②）要和 `buildExplainUser` 实际发出去的字段对得上，那条对照用例读的是
 * 同一个常量——在组件里另写一份的话，用例绿着、屏幕上说的却是另一套。
 *
 * ## 为什么用本组自己的「保存」，不跟页脚那颗、也不失焦自动存（Xixi 2026-11-13 定）
 *
 * 页脚的「保存」只管 LLM 供应商那一组；混用的话"点了保存到底存了什么"说不清。
 * 不失焦自动存，是因为这段文字**会发出去**：发什么应该是用户按下按钮决定的，
 * 而不是光标离开文本框的副作用。
 *
 * ## 超过 500 字：不让保存，也不偷偷截断（Xixi 2026-11-13 定）
 *
 * 偷偷截了，用户会以为自己写的全都发出去了。所以超了就计数变色 + 按钮变灰 + 一句提示，
 * 让他自己删。主进程那边的截断只是兜底（见 `sanitizeAboutMe`）。
 */
export function AboutMeSettings() {
  const [text, setText] = useState('')
  /** 库里现在存的那份。和 text 不一样 = 有没保存的改动 */
  const [saved, setSaved] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    void window.api.getAboutMe().then((v) => {
      setSaved(v)
      setText(v)
    })
  }, [])

  // 按字符数（emoji 算 1 个），和主进程截断用的是同一个函数
  const length = aboutMeLength(text.trim())
  const over = length > ABOUT_ME_MAX_CHARS
  const dirty = saved !== null && text.trim() !== saved

  const save = async () => {
    setBusy(true)
    setResult(null)
    try {
      const stored = await window.api.setAboutMe(text)
      // 回填主进程**实际存下的**那份（去过首尾空白），免得屏幕上的和存的不一样
      setSaved(stored)
      setText(stored)
      setResult({
        ok: true,
        text: stored ? '已保存。' : '已清空，之后 AI 解词不再发送「关于我」。',
      })
    } catch {
      setResult({ ok: false, text: '没能保存，请再试一次。' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="settings-group about-me"
      data-testid="about-me-settings"
      data-loaded={saved !== null}
    >
      <h3>关于我</h3>

      <textarea
        data-testid="about-me-input"
        rows={4}
        placeholder={ABOUT_ME_PLACEHOLDER}
        value={text}
        disabled={saved === null}
        aria-describedby="about-me-privacy"
        onChange={(e) => {
          setText(e.target.value)
          setResult(null)
        }}
      />

      <div className="about-me-bar">
        <span
          className={over ? 'about-me-count over' : 'about-me-count'}
          data-testid="about-me-count"
          data-over={over}
        >
          {length} / {ABOUT_ME_MAX_CHARS}
        </span>
        <button
          type="button"
          className="badge"
          data-testid="about-me-save"
          disabled={saved === null || busy || over || !dirty}
          onClick={() => void save()}
        >
          保存
        </button>
      </div>

      {over && (
        <p className="about-me-over" data-testid="about-me-over" role="status">
          超过 {ABOUT_ME_MAX_CHARS} 字，删掉一些再保存。
        </p>
      )}

      {/*
        ② 一直显示（占位提示一打字就消失，不能指望它说出境这件事）。
        ⚠️ 文案在 @shared/about-me，别在这里改字——对照用例读的是那个常量。
      */}
      <p className="muted hint" id="about-me-privacy" data-testid="about-me-privacy">
        {ABOUT_ME_PRIVACY}
      </p>
      <p className="muted hint" data-testid="about-me-cache-note">
        {ABOUT_ME_CACHE_NOTE}
      </p>

      {result && (
        <p
          className={result.ok ? 'ok-line' : 'alert'}
          data-testid="about-me-result"
          data-ok={result.ok}
          role={result.ok ? 'status' : 'alert'}
        >
          {result.text}
        </p>
      )}
    </section>
  )
}
