import { AboutMeSettings } from './AboutMeSettings'
import { AudioSettings } from './AudioSettings'
import { ExplainSettings } from './ExplainSettings'
import { GoalSettings } from './GoalSettings'
import { LlmSettings } from './LlmSettings'
import { RecordSettings } from './RecordSettings'
import { ReviewSettings } from './ReviewSettings'
import { SegmentSettings } from './SegmentSettings'

/**
 * 设置页（v2.2）。**独立页面**，不再是叠在播放页上方、把播放页往下推的面板。
 *
 * 分三组，按"离跟读多近"排：跟读 → 查词与 AI → 复习与目标。原来 LLM 供应商排在最前，
 * 而它只是 AI 讲解和补标点要用的东西——不配置也能跟读、查词典、录音、复习。
 *
 * 每一行各认各的通道和 store，互相之间不传 props：
 *   · RecordSettings   shadow:getConfig 的 record + recording:usage / clear
 *   · SegmentSettings  shadow:getConfig 的 pauseMs
 *   · LlmSettings      settings:get / settings:save（服务商 + key）
 *   · AboutMeSettings  lookup:aboutMe:get / set
 *   · ExplainSettings  explain:count / explain:clear
 *   · AudioSettings    只读系统语音
 *   · ReviewSettings   review:getConfig
 *   · GoalSettings     study:setGoal / study:setBeep
 *
 * 「自动跟读」那一组和「跟读录音」的开关在 v2.2 取消了：录音改成跟读时手动开始和结束。
 *
 * 这一页只有一个主要按钮：AI 服务的「保存」。别的保存都是次要按钮。
 */
export function SettingsPage({ onBack }: { onBack: () => void }) {
  return (
    /*
      data-ready 是各页面共用的"可以截图了"的标记（见 tests/e2e/fixtures.ts 的 waitReady）。
      设置页的骨架是同步画出来的，各行的值各自读回来、读到之前有自己的「读取中…」，所以一挂载就算就绪。
    */
    <div className="settings-page" data-testid="settings-panel" data-ready="true">
      <button type="button" className="text-btn settings-back" data-testid="settings-close" onClick={onBack}>
        返回跟读
      </button>
      <h1>设置</h1>

      <section className="settings-section" data-testid="settings-section-shadow">
        <h2>跟读</h2>
        <RecordSettings />
        <SegmentSettings />
      </section>

      <section className="settings-section" data-testid="settings-section-ai">
        <h2>查词与 AI</h2>
        <LlmSettings />
        {/*
          「关于我」和「AI 解词记录」紧跟 AI 服务：前者是"会随解词发给上面这个服务商的东西"，
          后者是"用它生成的东西存在哪、怎么清"，隔开放这两句话就指不到东西。
        */}
        <AboutMeSettings />
        <ExplainSettings />
        <AudioSettings />
      </section>

      <section className="settings-section" data-testid="settings-section-review">
        <h2>复习与目标</h2>
        <ReviewSettings />
        <GoalSettings />
      </section>
    </div>
  )
}
