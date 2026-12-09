import { useEffect, useState } from 'react'
import { RecordLimitNotice } from './components/RecordLimitNotice'
import { SettingsPage } from './components/settings/SettingsPage'
import { useSpeechStore } from './store/speech'
import { useUiStore } from './store/ui'
import { StudyTimer } from './components/StudyTimer'
import { PlayPage } from './pages/PlayPage'
import { ReviewPage } from './pages/ReviewPage'
import { VocabPage } from './pages/VocabPage'
import { useVocabStore } from './store/vocab'

type Tab = 'play' | 'vocab' | 'review'

/*
  testid 仍叫 tab-play：它指的是同一个页面，只是字从「播放」改成了「跟读」——
  这个应用的主线是影子跟读，「播放」说的是手段不是目的。
*/
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'play', label: '跟读' },
  { id: 'vocab', label: '生词本' },
  { id: 'review', label: '复习' },
]

export function App() {
  const [tab, setTab] = useState<Tab>('play')
  /*
    "现在是不是在设置页"放在 store 里（v2.1-M2-4）：查词卡片在"没配好 AI"时
    要给一个「打开设置」按钮，而它在三层之下。见 src/store/ui.ts。
  */
  /*
    朗读的语音列表要在启动时取（`getVoices()` 第一次常常返回空，得等
    `voiceschanged`），卸载时要把麦放回去——漏了的表现是自动跟读静默失效。
  */
  const initSpeech = useSpeechStore((s) => s.init)
  useEffect(() => initSpeech(), [initSpeech])

  const showSettings = useUiStore((s) => s.settingsOpen)
  const openSettings = useUiStore((s) => s.openSettings)
  const closeSettings = useUiStore((s) => s.closeSettings)

  /** 去某一页。设置是独立页面，所以点导航、点报头都要先从设置页出来 */
  const go = (next: Tab) => {
    closeSettings()
    setTab(next)
  }
  const due = useVocabStore((s) => s.summary.due)
  const loadVocab = useVocabStore((s) => s.load)

  /**
   * 复习角标的数字（v2-M5 §7.1 第 5 条）。
   *
   * 数字本身 M7 就有了，数据也是现成的（`review:overview` → summary.due）。
   * 这一行 `load()` 是补一个**真缺口**：在它之前，全仓库只有生词本页、
   * 复习页、设置页挂载时会调 load()。冷启动停在跟读页的话 summary.due
   * 一直是 0，数字**根本不显示**——而它存在的全部意义就是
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
        顶栏（v2.2 报头）。两行：
          第一行三格 [今日已练 | EchoMate | 设置]，报头永远在正中；
          第二行是页面导航，居中，上面一条细线、下面一条双线。

        ⚠️ 整条顶栏是**拖动窗口的区域**（原生标题栏已经隐藏，见
        electron/main/index.ts）。里面每个可点的东西都必须 no-drag，
        规则写在 index.css 的 .topbar 那一段——漏掉一个的表现是
        "那个按钮点不动"，而且不报任何错。
      */}
      <header className="topbar" data-testid="topbar">
        <div className="topbar-row">
          {/*
            今日已练：计时、目标、打卡合并成的唯一入口（见 StudyTimer）。
            **挂在这一层**：三个页面和设置页都要看得见，而且切页时它不能重新挂载——
            重新挂载会 teardown ticker、再 load 一次，表会"卡一下"。
            左上角是 macOS 的红黄绿，这一格的左边距给它们让了位置（见 shell.css）。
          */}
          <div className="topbar-left">
            <StudyTimer />
          </div>

          {/* 报头。点它回到「跟读」页——和网站的 logo 回首页同一个习惯 */}
          <button type="button" className="brand" data-testid="app-brand" onClick={() => go('play')}>
            EchoMate
          </button>

          <div className="topbar-right">
            <button
              type="button"
              className="topbar-link"
              data-testid="settings-open"
              data-open={showSettings}
              aria-current={showSettings ? 'page' : undefined}
              onClick={openSettings}
            >
              设置
            </button>
          </div>
        </div>

        {/*
          在设置页时三个标签都不加粗（那时哪一页都不是"当前页"），
          但 data-active 仍然记着从设置页回来会落在哪一页。
        */}
        <nav className="tabs" aria-label="页面" data-testid="tabs" data-active={tab}>
          {TABS.map((t) => {
            const on = !showSettings && tab === t.id
            return (
              <button
                key={t.id}
                type="button"
                className={`tab ${on ? 'on' : ''}`}
                data-testid={`tab-${t.id}`}
                data-active={on}
                aria-current={on ? 'page' : undefined}
                onClick={() => go(t.id)}
              >
                {t.label}
                {/* 到期数直接跟在字后面，纯数字——不点进去也知道今天有几条要复习 */}
                {t.id === 'review' && due > 0 && (
                  <span className="tab-due" data-testid="tab-due-count">
                    {due}
                  </span>
                )}
              </button>
            )
          })}
        </nav>
      </header>

      {/*
        提示条区域。横在顶栏正下方、三列上方，横跨全宽，**在布局流里**——
        它把三列整体往下推，不是浮层，所以不会盖住正在练的那一句。

        现在只剩「录音已满」一条：它要用户做一个决定（清理 / 不清理）。
        达到今日目标的那条横幅在 v2.2 去掉了——进度环变绿就是反馈。

        挂在 App 这一层而不是播放页里：录音占用是**全局**的（不分视频、不分页面），
        用户正在生词本里复习时录音停了，挂在播放页里的话他看不到任何解释。
      */}
      <div className="notices" data-testid="notices">
        <RecordLimitNotice />
      </div>

      {/*
        顶栏和提示条以下的全部。**它是唯一的滚动容器**：
        生词本 / 复习 / 设置页在这里面正常滚，而播放页撑满它的高度、
        由三列各自在内部滚（字幕列滚字幕、视频库滚列表）。
      */}
      <div className="app-body" data-testid="app-body">
        {/*
          播放页**永远挂着**，只是切走时隐藏——进设置页也一样。
          条件渲染会走 unmount → PlayPage 的清理把播放器销毁，
          于是"去设置里看一眼再回来"等于从头开始，进度、跟读位置全没了。

          生词本、复习和设置页反过来：只在选中时挂载。这样它们的 DOM 不会在播放页
          上下文里出现（卡片正文是同一个组件、同一批 data-testid，
          两份同时在 DOM 里会让选择器变得含糊）。
        */}
        <div className="page-slot" hidden={showSettings || tab !== 'play'}>
          <PlayPage />
        </div>
        {!showSettings && tab === 'vocab' && (
          <VocabPage onJump={() => setTab('play')} onReview={() => setTab('review')} />
        )}
        {!showSettings && tab === 'review' && <ReviewPage onJump={() => setTab('play')} />}

        {/*
          设置是**独立页面**（v2.2）：整页显示，不再叠在播放页上方把它往下推。
          「返回跟读」回的是跟读页，不管是从哪一页进来的——设置里绝大多数项是跟读用的。
        */}
        {showSettings && <SettingsPage onBack={() => go('play')} />}
      </div>
    </div>
  )
}
