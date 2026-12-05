import { useState } from 'react'
import { useLookupStore } from '../store/lookup'

/**
 * 查词搜索框（v2.1-M2-4，TDD §5.5）。
 *
 * ## 它只是"没有划词时也能查"的入口
 *
 * 不做历史记录、不做自动补全、不另开一块结果区——**结果就显示在下面那张
 * 查词卡片里**，和划词查出来的是同一张。两套结果区的表现是"同一个词在两个
 * 地方显示得不一样"，而那正是 CardBody 当初被抽成一个组件要避免的事。
 *
 * ## 为什么它值得有
 *
 * 词典是离线的、零成本的，而字幕里没有的词（想起来一个词想查）原本只能
 * 去别的应用查。放一个输入框的代价是十几行，收益是"这个应用能当词典用"。
 *
 * ⚠️ 空输入不查：`queryDict` 对空串会直接返回，但那样卡片会先闪一下再空着。
 * 在这里拦住，表现上就是"什么都没发生"。
 */
export function DictSearch() {
  const [text, setText] = useState('')
  const select = useLookupStore((s) => s.select)
  const queryDict = useLookupStore((s) => s.queryDict)

  const submit = () => {
    const term = text.trim()
    if (!term) return
    /*
      走和划词**完全一样**的那条路：先 select 构造待查项（它负责清理选区文本、
      判断是词 / 词组 / 句子），再 queryDict。
      自己拼一个 pending 的话，"词组和句子怎么判"就会有第二套实现。

      context 传空串：搜索框里的词**不来自任何一句字幕**，硬塞一个上下文
      会让收藏后的「原句」显示成一句不相干的话。
    */
    select(term, '', 0, 0)
    void queryDict()
  }

  return (
    <div className="dict-search" data-testid="dict-search">
      <input
        type="search"
        value={text}
        placeholder="查个词 —— 字幕里没有的也能查"
        data-testid="dict-search-input"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
        }}
      />
      <button type="button" data-testid="dict-search-go" disabled={!text.trim()} onClick={submit}>
        查词
      </button>
    </div>
  )
}
