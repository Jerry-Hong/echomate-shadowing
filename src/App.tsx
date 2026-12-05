import { useEffect, useState } from 'react'
import { CheckinButton } from './components/CheckinButton'
import { RecordLimitNotice } from './components/RecordLimitNotice'
import { SettingsPanel } from './components/settings/SettingsPanel'
import { useSpeechStore } from './store/speech'
import { useUiStore } from './store/ui'
import { StudyReminder } from './components/StudyReminder'
import { StudyTimer } from './components/StudyTimer'
import { PlayPage } from './pages/PlayPage'
import { ReviewPage } from './pages/ReviewPage'
import { VocabPage } from './pages/VocabPage'
import { useVocabStore } from './store/vocab'

type Tab = 'play' | 'vocab' | 'review'

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'play', label: '播放' },
  { id: 'vocab', label: '生词本' },
  { id: 'review', label: '复习' },
]

export function App() {
  const [tab, setTab] = useState<Tab>('play')
  /*
    设置面板的开关搬到了 store（v2.1-M2-4）：查词卡片在"没配好 AI"时
    要给一个「打开设置」按钮，而它在三层之下。见 src/store/ui.ts。
  */
  /*
    朗读的语音列表要在启动时取（`getVoices()` 第一次常常返回空，得等
    `voiceschanged`），卸载时要把麦放回去——漏了的表现是自动跟读静默失效。
  */
  const initSpeech = useSpeechStore((s) => s.init)
  useEffect(() => initSpeech(), [initSpeech])

  const showSettings = useUiStore((s) => s.settingsOpen)
  const toggleSettings = useUiStore((s) => s.toggleSettings)
  const closeSettings = useUiStore((s) => s.closeSettings)
  const due = useVocabStore((s) => s.summary.due)
  const loadVocab = useVocabStore((s) => s.load)

  /**
   * 复习角标的数字（v2-M5 §7.1 第 5 条）。
   *
   * 角标本身 M7 就有了，数据也是现成的（`review:overview` → summary.due）。
   * 这一行 `load()` 是补一个**真缺口**：在它之前，全仓库只有生词本页、
   * 复习页、设置页挂载时会调 load()。冷启动停在播放页的话 summary.due
   * 一直是 0，角标**根本不显示**——而角标存在的全部意义就是
   * "不点进去也知道今天有几条要复习"。
   *
   * 纯本地 SQLite 读，不联网、不碰 LLM，放在应用起来时跑一次是安全的。
   */
  useEffect(() => {
    void loadVocab()
  }, [loadVocab])

  return (
    <div className="app">
      {/*
        顶栏（v2-M5 §7.1 第 1 条）。替换掉原来的 .tabs 加播放页里那个
        「影子跟读」大标题。三列 grid（1fr auto 1fr）：标签在正中，
        左右两边各自靠边，这样标签不会随计时器的宽度左右漂。

        ⚠️ 整条顶栏是**拖动窗口的区域**（原生标题栏已经隐藏，见
        electron/main/index.ts）。里面每个可点的东西都必须 no-drag，
        规则写在 index.css 的 .topbar 那一段——漏掉一个的表现是
        "那个按钮点不动"，而且不报任何错。
      */}
      <header className="topbar" data-testid="topbar">
        <div className="topbar-left">
          <span className="brand" data-testid="app-brand">
            EchoMate
          </span>
        </div>

        <nav className="tabs" data-testid="tabs" data-active={tab}>
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`tab ${tab === t.id ? 'on' : ''}`}
              data-testid={`tab-${t.id}`}
              data-active={tab === t.id}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.id === 'review' && due > 0 && (
                <span className="tab-badge" data-testid="tab-due-count">
                  {due}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          {/*
            学习计时器。位置从"tab 栏右侧的绝对定位"换成了顶栏右槽里的
            普通 flex 项，但**仍然挂在这一层**，理由和 v2-M3 一样：
            三个页面都要看得见，而且切 tab 时它不能重新挂载——
            重新挂载会 teardown ticker、再 load 一次，表会"卡一下"。
            三段式的新样子是第 3 步的事，这一步只管把它放进顶栏。
          */}
          <StudyTimer />
          {/*
            打卡（v2.1-M6-2，TDD §9.1）。插在计时器之后、分隔线之前：右槽最左边仍是计时器。
            ⚠️ 1100px 时顶栏不能重叠——topbar.spec「最窄窗口下顶栏不重叠、不换行」量过，
            加它之前临界宽度 855px、加之后见 TDD §9.6。
          */}
          <CheckinButton />
          <span className="topbar-sep" aria-hidden="true" />
          <button
            type="button"
            className="badge"
            data-testid="settings-open"
            data-open={showSettings}
            onClick={toggleSettings}
          >
            设置
          </button>
        </div>
      </header>

      {/*
        提示条区域（v2-M5 §7.1 第 4 条）。横在顶栏正下方、三列上方，
        横跨全宽，**在布局流里**——它把三列整体往下推，不是浮层，
        所以不会盖住正在练的那一句（§5.1 / §6.7 一直是这个立场）。

        ⚠️ **录音已满排在到点提醒前面**，这个顺序是有意的：它要用户做一个
        决定（清理 / 不清理），而到点提醒只是告知。两条同时出现时，
        需要动手的那条在上面。

        两条都挂在 App 这一层而不是播放页里：录音占用是**全局**的
        （不分视频、不分页面），用户正在生词本里复习时录音停了，
        挂在播放页里的话他看不到任何解释。
      */}
      <div className="notices" data-testid="notices">
        <RecordLimitNotice />
        <StudyReminder />
      </div>

      {/*
        顶栏和提示条以下的全部。**它是唯一的滚动容器**：
        生词本 / 复习 / 设置页在这里面正常滚，而播放页撑满它的高度、
        由三列各自在内部滚（字幕列滚字幕、视频库滚列表）。

        这样顶栏和提示条永远钉在上面——第 2 步用 position: sticky 顶着，
        现在换成真正的壳子，那条 sticky 已经删掉。
      */}
      <div className="app-body" data-testid="app-body">
        {/*
          设置面板**从播放页提到了这一层**（第 2 步）。入口「设置」在顶栏上、
          三个页面都点得到，面板却留在播放页里的话，在生词本页点「设置」
          会什么都不发生。

          外面那层 .settings-layer 把它框回原来的宽度和边距，
          这样"设置页只换配色、不改布局"这条还成立（§7.1 第 2 条）。
        */}
        {showSettings && (
          <div className="settings-layer">
            <SettingsPanel onClose={closeSettings} />
          </div>
        )}

        {/*
          播放页**永远挂着**，只是切走时隐藏。
          条件渲染会走 unmount → PlayPage 的清理把播放器销毁，
          于是"去生词本看一眼再回来"等于从头开始，进度、跟读位置全没了。

          生词本和复习页反过来：只在选中时挂载。这样它们的 DOM 不会在播放页
          上下文里出现（卡片正文是同一个组件、同一批 data-testid，
          两份同时在 DOM 里会让选择器变得含糊）。
        */}
        <div className="page-slot" hidden={tab !== 'play'}>
          <PlayPage />
        </div>
        {tab === 'vocab' && <VocabPage onJump={() => setTab('play')} />}
        {tab === 'review' && <ReviewPage />}
      </div>
    </div>
  )
}
