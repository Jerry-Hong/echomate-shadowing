import { useSpeechStore } from '../../store/speech'

/**
 * 发音设置（v2.1-M2-5，TDD §5.4）。
 *
 * **没有可配的东西**：发音只用 macOS 系统朗读（离线、不联网）。
 * 这一节留着是为了把这件事说清楚，并报告"这台机器有没有英语语音"。
 *
 * ## 这里曾有「在线真人发音」开关（v2.1-M2-5 ~ M7-5d）
 *
 * v2.1-M7-5e 整个删掉了（ADR-8）：dictionaryapi.dev 给的录音地址在它服务器上是 404，
 * 开关开着也只会退回系统朗读（M7-7 ⑬ 真机实测）。
 * `tests/e2e/lookup.spec.ts`「朗读」那组断言设置页上**没有**这个开关。
 */
export function AudioSettings() {
  const voice = useSpeechStore((s) => s.voice)

  return (
    <section className="settings-group" data-testid="audio-settings">
      <h3>发音</h3>

      <p className="muted hint" data-testid="audio-settings-note">
        查词卡片上的 🔊 使用 macOS 系统朗读：离线、不联网、一点就响。
      </p>

      {/*
        这台机器有没有英语语音是**事实不是选项**，所以只报告、不给开关。
        没有的话朗读整个不可用，那是用户必须知道的事（§5.4：不许静默失败）。
      */}
      {voice === 'none' && (
        <p className="muted hint" data-testid="no-english-voice">
          这台机器没有英语朗读语音，朗读用不了。可以在「系统设置 → 辅助功能 →
          朗读内容」里添加一个英语语音。
        </p>
      )}
    </section>
  )
}
