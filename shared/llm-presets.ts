/**
 * 常见 OpenAI 兼容服务的接口地址，设置页一键填入。
 *
 * 放在 shared 而不是主进程：渲染进程要用它渲染按钮。
 * 主进程那边的 llm/config.ts 只管解析与合并，不含任何界面用的数据。
 */
/**
 * OpenAI 的推荐模型：设置页「OpenAI」预设一键填入的、和模型名输入框的占位提示**共用这一个**（v2.1-M4-7）。
 *
 * 2026-11-27 Xixi 定为 `gpt-5.6-terra`（原来是 `gpt-4o-mini`）。依据是 M4-7 两轮模型对比（TDD §7.7）：
 *   · 5 个 OpenAI 模型 × 8 个用例；只有 gpt-5.x 能写满 60~120 行，4o 这一档提示词推不动（输出 token 基本不变）；
 *   · 机检挑出 luna / terra 两个候选，Xixi 逐篇读完 16 篇，选 terra："有学习和看进去的欲望"，没发现讲错的地方。
 * 代价（照实写，以后对账用）：每次解词约 $0.027（gpt-4o 约 $0.0087、luna 约 $0.0022），
 * 首片 0.7~25 秒（中位 15.9s）——所以推理分支首片前放宽到 90 秒、界面显示「模型还在思考」（修复 D）。
 *
 * ⚠️ 这里**只改预设和占位**，不动任何人已经存下的 `llm.model`：用户自己填过的模型名照旧。
 * ⚠️ 它是推理型模型：发 `max_tokens` 会 400，靠 openai-compatible 那道"按供应商报错换 max_completion_tokens"的兜底（修复 A）。
 */
export const RECOMMENDED_OPENAI_MODEL = 'gpt-5.6-terra'

export const OPENAI_COMPATIBLE_PRESETS: Array<{ label: string; baseUrl: string; model: string }> = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: RECOMMENDED_OPENAI_MODEL },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  {
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  { label: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
]
