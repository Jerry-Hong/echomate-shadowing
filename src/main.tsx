import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './index.css'
// 顶栏、今日已练浮层、设置页的样式。必须在 index.css 之后：它靠后加载来覆盖那边的同名规则
import './styles/shell.css'
import './styles/pages.css'
// 钥匙串说明那一块的样式
import './styles/keychain.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
