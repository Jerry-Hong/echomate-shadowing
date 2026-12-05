import type { Page } from '@playwright/test'
import { _electron } from '@playwright/test'
import { resolve } from 'node:path'
import {
  CAPTIONS_FIXTURE,
  LONG_CAPTIONS_FIXTURE,
  SPEAKER_CHANGE_FIXTURE,
  TAIL_CAPTIONS_FIXTURE,
  TAIL_EARLY_CAPTIONS_FIXTURE,
  expect,
  seekTo,
  shoot,
  test,
  unhover,
} from './fixtures'

/**
 * 字幕遮盖的端到端（v2-M2 §4B.7）。
 *
 * 断言刻意不只数元素：遮没遮住要去量"这个字用户到底看不看得见"
 * （ghost 的 visibility、色块的可见性、选区里有没有那几个字）。
 * M1 那条换人分隔线就是元素数全对、CSS 不生效、测试却绿着。
 */

const ROOT = resolve(import.meta.dirname, '../..')
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

async function load(page: Page): Promise<void> {
  await page.getByTestId('url-input').fill(URL)
  await page.getByTestId('load-button').click()
  await expect(page.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()
}

interface WordState {
  text: string
  masked: boolean
}

/**
 * 第 index 句里每个词的原文 + 遮没遮，**按文档顺序**。
 *
 * 按 DOM 走而不是按 textContent 整体切：只有这样才分得清
 * "这个词是色块里的" 还是 "这个词就摆在那儿"。
 */
async function wordStatesOf(page: Page, index = 0): Promise<WordState[]> {
  return page
    .getByTestId('sentence')
    .nth(index)
    .evaluate((el) => {
      const WORD = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu
      const out: Array<{ text: string; masked: boolean }> = []
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          for (const m of (node.textContent ?? '').matchAll(WORD)) {
            out.push({ text: m[0], masked: false })
          }
        } else if (node instanceof HTMLElement && node.classList.contains('mask')) {
          out.push({ text: node.textContent ?? '', masked: true })
        }
      }
      return out
    })
}

/** 第 index 句里被遮住的那些词的原文 */
async function maskedWordsOf(page: Page, index = 0): Promise<string[]> {
  return (await wordStatesOf(page, index)).filter((w) => w.masked).map((w) => w.text)
}

/** 第 index 句的全部词核，顺序和原文一致 */
async function wordsOf(page: Page, index = 0): Promise<string[]> {
  return (await wordStatesOf(page, index)).map((w) => w.text)
}

/** 把一段文字切成词元。比子串匹配靠谱：被遮的 "is" 和可见的 "This" 不能混为一谈 */
function tokens(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) ?? []
}

/**
 * 在第 index 句里框选一个词，并派发真实的 mouseup（走组件上那个 onSelect）。
 *
 * @param pick 'masked' 选一个被遮的词（整个色块）；'plain' 选一个没被遮的词
 * @returns 浏览器自己认定的选区文本
 */
async function selectWord(page: Page, pick: 'masked' | 'plain', index = 0): Promise<string> {
  return page.evaluate(
    ({ pick, index }) => {
      const el = document.querySelectorAll('[data-testid="sentence"]')[index]
      const sel = window.getSelection()!
      const range = document.createRange()

      if (pick === 'masked') {
        const mask = el.querySelector('.mask')
        if (!mask) throw new Error('这一句里没有被遮的词')
        range.selectNodeContents(mask)
      } else {
        // 直系文本节点 = 没被包进 .mask 的那些，也就是没被遮的词和标点
        const node = [...el.childNodes].find(
          (n) => n.nodeType === Node.TEXT_NODE && /[\p{L}\p{N}]{2,}/u.test(n.textContent ?? ''),
        )
        if (!node) throw new Error('这一句里没有没被遮的词')
        const m = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/u.exec(node.textContent ?? '')!
        range.setStart(node, m.index)
        range.setEnd(node, m.index + m[0].length)
      }

      sel.removeAllRanges()
      sel.addRange(range)
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return sel.toString()
    },
    { pick, index },
  )
}

test('默认不遮盖：全文完整显示，比例按钮置灰', async ({ window }) => {
  await load(window)

  await expect(window.locator('[data-testid="mask-bar"][data-mode="none"]')).toBeVisible()
  await expect(window.getByTestId('mask-mode-none')).toHaveAttribute('data-on', 'true')
  await expect(window.getByTestId('masked-word')).toHaveCount(0)

  // 不遮盖时比例不起作用（§4B.1）
  await expect(window.getByTestId('mask-ratio-50')).toBeDisabled()
  await expect(window.getByTestId('mask-ratio-100')).toBeDisabled()
})

/**
 * 控件上的文字。用例全靠 `data-testid` 定位，不钉一下的话
 * 文案改回去也没人会红——而这三个名字是用户唯一能看到的说明。
 *
 * 「始终遮盖」不叫「全部遮盖」：模式管的是**揭不揭开**，比例管的是
 * **遮多少**，叫「全部」容易被读成"和 100% 是一回事"。
 */
test('三种模式的名字和说明就是用户看到的那几个字', async ({ window }) => {
  await load(window)

  await expect(window.getByTestId('mask-mode-none')).toHaveText('不遮盖')
  await expect(window.getByTestId('mask-mode-all')).toHaveText('始终遮盖')
  await expect(window.getByTestId('mask-mode-reveal')).toHaveText('边听边揭')

  await expect(window.getByTestId('mask-mode-all')).toHaveAttribute(
    'title',
    '遮住的词一直不揭开，想看答案就切回「不遮盖」',
  )

  // 设置值没跟着文案变（库里存的还是 'all'）
  await window.getByTestId('mask-mode-all').click()
  const saved = await window.evaluate(() => globalThis.window.api.getShadowConfig())
  expect(saved.mask.mode).toBe('all')
})

test('始终遮盖 100%：每个词都盖住，而且用户真的看不到那几个字', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()

  const sentence = window.getByTestId('sentence').first()
  const blocks = sentence.getByTestId('masked-word')

  // 100% = 每个词都遮
  const words = await wordsOf(window)
  expect(words.length).toBeGreaterThan(3)
  await expect(blocks).toHaveCount(words.length)
  expect(await maskedWordsOf(window)).toEqual(words)

  // 色块看得见，字看不见——这两条缺一个都不算遮住了
  await expect(blocks.first()).toBeVisible()
  await unhover(window) // 读色块底色之前先清 hover（BACKLOG #54）
  const measured = await blocks.first().evaluate((el) => {
    const ghost = el.querySelector('.mask-ghost')!
    const gs = getComputedStyle(ghost)
    const block = getComputedStyle(el, '::before')
    return {
      ghostVisibility: gs.visibility,
      ghostUserSelect: gs.userSelect,
      blockBg: block.backgroundColor,
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height,
    }
  })
  expect(measured.ghostVisibility).toBe('hidden')
  expect(measured.ghostUserSelect).toBe('none')
  // 色块有实际底色，不是透明的（透明 = 等于没遮）
  expect(measured.blockBg).not.toBe('rgba(0, 0, 0, 0)')
  expect(measured.width).toBeGreaterThan(0)
  expect(measured.height).toBeGreaterThan(0)

  const shot = await shoot(window, 'mask-all-100')
  expect(shot).toBeTruthy()
})

test('50% 时每句恰好遮 round(词数/2) 个，标点照常露出来', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()

  for (let i = 0; i < 5; i++) {
    const words = await wordsOf(window, i)
    const masked = await maskedWordsOf(window, i)
    expect(masked, `第 ${i} 句`).toHaveLength(Math.round(words.length / 2))
    // 被遮的必须都是词核，不能把标点吃进去
    for (const w of masked) expect(w).toMatch(/^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*$/u)
  }
})

test('被遮的字不能通过选中复制看到', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()

  const states = await wordStatesOf(window, 0)
  expect(states.some((w) => w.masked)).toBe(true)
  expect(states.some((w) => !w.masked)).toBe(true)

  // 框选一整句，读浏览器自己给出的选区文本
  const selected = await window.evaluate(() => {
    const el = document.querySelectorAll('[data-testid="sentence"]')[0]
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = globalThis.window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    return sel.toString()
  })

  /**
   * 选区里的词元必须**恰好**是没被遮的那些，顺序也一样。
   *
   * 比"逐个 not.toContain(被遮的词)"强，也更准：子串匹配会把可见的
   * `This` 当成漏出了被遮的 `is`（第一版就是这么误报的），
   * 而且它只验了"没多"，验不到"没少"——把整句都变成色块同样能骗过去。
   */
  expect(tokens(selected)).toEqual(states.filter((w) => !w.masked).map((w) => w.text))
})

/**
 * 框选**整句**（必然跨过色块），返回浏览器认定的选区文本。
 *
 * 这才是 §4B.4 那道判断真正要挡的情形：选区里既有看得见的词、
 * 也盖着几个色块，`sel.toString()` 非空，不拦的话查词按钮照样会冒出来。
 *
 * ⚠️ 只选**一个色块**是验不到那道判断的——色块里的字不可选，
 * 选区文本是空串，`cleanSelection` 自己就把它挡掉了。
 * 第一版用例就是这么假绿的：把判断整段删掉，用例照样全绿。
 */
async function selectWholeSentence(page: Page, index = 0): Promise<string> {
  return page.evaluate((index) => {
    const el = document.querySelectorAll('[data-testid="sentence"]')[index]
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = globalThis.window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    return sel.toString()
  }, index)
}

test('选区包含被遮的词时不出查词按钮，同句没被遮的词照常能查', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()

  const states = await wordStatesOf(window, 0)
  expect(states.some((w) => w.masked)).toBe(true)
  expect(states.some((w) => !w.masked)).toBe(true)

  const trigger = window.getByTestId('lookup-trigger')

  // 先让按钮真的出现一次：否则"没出现"可能只是因为选区根本没建起来
  await selectWord(window, 'plain')
  await expect(trigger).toBeVisible()

  /**
   * **跨过色块的选区**：选区文本非空（能读到那几个没被遮的词），
   * 但里面盖着答案 —— 按钮必须消失。
   */
  const spanning = await selectWholeSentence(window, 0)
  expect(spanning.trim().length, '整句选区是空的，这条用例什么都没验到').toBeGreaterThan(0)
  await expect(trigger).toHaveCount(0)

  // 只选一个色块同样不出按钮（这条走的是"选区文本为空"那条路）
  await selectWord(window, 'plain')
  await expect(trigger).toBeVisible()
  await selectWord(window, 'masked')
  await expect(trigger).toHaveCount(0)

  // 回到没被遮的词，又能查了
  await selectWord(window, 'plain')
  await expect(trigger).toBeVisible()
})

test('不遮盖时整句照常能查（遮盖的判断没有误伤 v1 行为）', async ({ window }) => {
  await load(window)
  await expect(window.getByTestId('masked-word')).toHaveCount(0)

  await selectWholeSentence(window, 0)
  await expect(window.getByTestId('lookup-trigger')).toBeVisible()
})

test('遮盖开着时查一个没被遮的词，卡片里的「原句」也盖住同句被遮的词', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()

  const masked = await maskedWordsOf(window, 0)
  expect(masked.length).toBeGreaterThan(0)

  await selectWord(window, 'plain')
  await window.getByTestId('lookup-trigger').click()
  await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

  const context = window.getByTestId('lookup-context')
  await expect(context).toBeVisible()

  // 原句里那几个词同样是盖住的：ghost 隐藏、色块可见
  const inCard = await context.evaluate((el) =>
    [...el.querySelectorAll('.mask-ghost')].map((g) => ({
      text: g.textContent ?? '',
      visibility: getComputedStyle(g).visibility,
    })),
  )
  expect(inCard.length).toBeGreaterThan(0)
  expect(inCard.map((g) => g.text).sort()).toEqual([...masked].sort())
  for (const g of inCard) expect(g.visibility).toBe('hidden')

  // 用户能从卡片上"读"到的文字（去掉藏起来的 ghost）里，被遮的词一个都没有。
  // 按词元比，不按子串——可见的 This 里有 is，子串匹配会误报
  const visibleText = await context.evaluate((el) => {
    const clone = el.cloneNode(true) as HTMLElement
    clone.querySelectorAll('.mask-ghost').forEach((g) => g.remove())
    return clone.textContent ?? ''
  })
  const visibleTokens = tokens(visibleText)
  const states = await wordStatesOf(window, 0)
  for (const w of states.filter((x) => x.masked)) {
    // 这个词在句子里被遮了几次，可见文字里就该少几次
    const maskedTimes = states.filter((x) => x.masked && x.text === w.text).length
    const totalTimes = states.filter((x) => x.text === w.text).length
    expect(visibleTokens.filter((t) => t === w.text)).toHaveLength(totalTimes - maskedTimes)
  }
})

/**
 * 刚切到「边听边揭」时整篇都遮着——还没听过任何一句。
 *
 * （这条在 M2 第 3 步叫"表现同全部遮盖"，那时揭开逻辑还没做；
 * 第 4 步接上之后它钉的变成"起点状态"，名字跟着改了。）
 */
test('刚切到边听边揭时整篇都遮着，和始终遮盖的起点一样', async ({ window }) => {
  await load(window)

  await window.getByTestId('mask-mode-all').click()
  const underAll = await maskedWordsOf(window)
  expect(underAll.length).toBeGreaterThan(0)

  await window.getByTestId('mask-mode-reveal').click()
  await expect(window.locator('[data-testid="mask-bar"][data-mode="reveal"]')).toBeVisible()

  // 整篇仍然遮着（个数相同；位置因为重新洗牌可能不同，所以只比个数）
  const underReveal = await maskedWordsOf(window)
  expect(underReveal).toHaveLength(underAll.length)
  await expect(window.getByTestId('masked-word').first()).toBeVisible()
})

/**
 * §4B.3：**切换遮盖设置时字幕停在原位**，播放器也不跳转。
 *
 * 用长字幕替身，先把全文面板滚下去、把播放位置挪到中间并暂停，
 * 再一路切模式和比例——两个数都必须**一模一样**，不是"差不多"。
 */
test.describe('切换设置不动滚动位置和播放位置', () => {
  test.use({ fixtureCaptions: LONG_CAPTIONS_FIXTURE })

  test('切模式、切比例、切回不遮盖，scrollTop 和 currentMs 都不变', async ({ window }) => {
    await load(window)

    // 跟随播放会在当前句变化时自动滚，先关掉——这条用例要验的是
    // "切遮盖不会滚"，不是和自动滚动打架
    await window.getByTestId('follow-toggle').click()
    await expect(window.getByTestId('follow-toggle')).toHaveAttribute('data-follow', 'false')

    // 播放位置挪到中间再暂停（暂停后假播放器的时钟就停住了，可以精确比对）
    await window.getByTestId('seek').fill('60000')
    await window.getByTestId('play-toggle').click()
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
    await window.getByTestId('play-toggle').click()
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')

    const body = window.getByTestId('transcript-body')
    await body.evaluate((el) => el.scrollTo({ top: 400 }))

    const snapshot = async () => ({
      scrollTop: await body.evaluate((el) => el.scrollTop),
      currentMs: Number(await window.getByTestId('controls').getAttribute('data-current-ms')),
    })

    const before = await snapshot()
    expect(before.scrollTop).toBeGreaterThan(0)
    expect(before.currentMs).toBeGreaterThan(0)

    for (const id of [
      'mask-mode-all',
      'mask-ratio-50',
      'mask-ratio-100',
      'mask-mode-reveal',
      'mask-mode-none',
    ]) {
      await window.getByTestId(id).click()
      // 等这一次切换真的落到界面上，再量（不然可能量在它生效之前）
      await expect(window.getByTestId('mask-bar')).toBeVisible()
      expect(await snapshot(), `点了 ${id} 之后`).toEqual(before)
    }
  })
})

/**
 * "揭开时整行不跳动"（Xixi 2026-10-10 定）。
 *
 * 色块的宽度不是算出来的，是让真词自己撑出来的（ghost 用 visibility: hidden，
 * 仍然占位）。所以遮和不遮两种状态下，这一句的**行数和高度必须完全一样**，
 * 宽度只允许有亚像素级的差别（inline-block 边界上丢了字距微调）。
 */
test('遮上和揭开，句子的行数与高度完全一致，宽度几乎不变', async ({ window }) => {
  await load(window)

  const box = async () =>
    window
      .getByTestId('sentence')
      .first()
      .evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { lines: el.getClientRects().length, height: r.height, width: r.width }
      })

  const plain = await box()
  await window.getByTestId('mask-mode-all').click()
  await expect(window.getByTestId('masked-word').first()).toBeVisible()
  const masked = await box()

  expect(masked.lines).toBe(plain.lines)
  expect(masked.height).toBe(plain.height)
  expect(Math.abs(masked.width - plain.width)).toBeLessThan(2)
})

test('每次选择都重新洗牌；同一次选择内重播、重渲染都不变', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()

  const pattern = async () => (await maskedWordsOf(window, 0)).join('|')
  const first = await pattern()

  // 同一次选择内：重播、点句子回切、切 tab 回来——都不许变
  await window.getByTestId('play-toggle').click()
  await window.waitForTimeout(300)
  expect(await pattern()).toBe(first)

  await window.getByTestId('sentence').nth(2).click()
  expect(await pattern()).toBe(first)

  await window.getByTestId('tab-vocab').click()
  await window.getByTestId('tab-play').click()
  expect(await pattern()).toBe(first)

  // 再选一次 50%（同一个值）——§4B.2 说的是"每次**选择**都重新随机"
  const after: string[] = []
  for (let i = 0; i < 5; i++) {
    await window.getByTestId('mask-ratio-50').click()
    after.push(await pattern())
  }
  expect(after.some((p) => p !== first), '连选五次 50%，挖的洞一次都没变过').toBe(true)
})

test('重新打开视频重新洗牌', async ({ window }) => {
  await load(window)
  await window.getByTestId('mask-mode-all').click()
  await window.getByTestId('mask-ratio-50').click()

  const pattern = async () => (await maskedWordsOf(window, 0)).join('|')
  const first = await pattern()

  const after: string[] = []
  for (let i = 0; i < 5; i++) {
    await load(window)
    after.push(await pattern())
  }
  expect(after.some((p) => p !== first), '重开五次视频，挖的洞一次都没变过').toBe(true)
})

test('遮盖不改 unit.text：被遮的句子仍然按完整文本参与断句与定位', async ({ window }) => {
  await load(window)

  const textsOf = () =>
    window.getByTestId('sentence').evaluateAll((els) => els.map((e) => e.textContent ?? ''))
  const before = await textsOf()

  await window.getByTestId('mask-mode-all').click()
  await expect(window.getByTestId('masked-word').first()).toBeVisible()

  // textContent 把 ghost 里的字也算进来，所以它就是 unit.text——一个字都不该变
  expect(await textsOf()).toEqual(before)
  // 句子数和单元数也没变
  await expect(window.locator('[data-testid="transcript"]')).toHaveAttribute(
    'data-unit-count',
    String(before.length),
  )
})

test('模式和比例记得住，重开应用还在（种子不存）', async ({ window, userDataDir }) => {
  await load(window)
  await window.getByTestId('mask-mode-reveal').click()
  await window.getByTestId('mask-ratio-50').click()
  await expect(window.locator('[data-testid="mask-bar"][data-mode="reveal"][data-ratio="50"]')).toBeVisible()

  const app2 = await _electron.launch({
    args: [ROOT],
    cwd: ROOT,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      SHADOW_USER_DATA: userDataDir,
      SHADOW_FAKE_PLAYER: '1',
      SHADOW_FIXTURE_CAPTIONS: CAPTIONS_FIXTURE,
      SHADOW_FAKE_DICT: '1',
      SHADOW_FAKE_LLM: 'ok',
      SHADOW_NO_NETWORK: '1',
      NODE_ENV: 'test',
    },
  })
  try {
    const w2 = await app2.firstWindow()
    await w2.waitForLoadState('domcontentloaded')
    // 控件挂在播放页的跟读控制条下面，得先有个视频（和 ShadowControls 一样）
    await load(w2)
    await expect(
      w2.locator('[data-testid="mask-bar"][data-mode="reveal"][data-ratio="50"]'),
    ).toBeVisible()

    // 种子不落库：settings 表里只有模式和比例两行
    const keys = await w2.evaluate(() => globalThis.window.api.getShadowConfig())
    expect(Object.keys(keys.mask).sort()).toEqual(['mode', 'ratio'])
  } finally {
    await app2.close()
  }
})

// ---------------------------------------------------------------------------
// 边听边揭的揭开时机（v2-M2 §4B.3，第 4 步）
// ---------------------------------------------------------------------------

/**
 * 第 index 句**用户现在看不看得见字**。
 *
 * 刻意不读 `data-masked`：那是组件自己说的话，它说错了这条断言也跟着错。
 * 这里看的是真东西——还有没有色块、ghost 是不是真的藏着。
 */
async function visuallyRevealed(page: Page, index: number): Promise<boolean> {
  return page
    .getByTestId('sentence')
    .nth(index)
    .evaluate((el) => {
      const masks = [...el.querySelectorAll('.mask')]
      if (masks.length === 0) return true
      // 还有色块，但万一它们其实是可见的（CSS 没生效），那也不算"遮着"
      return masks.every((m) => {
        const ghost = m.querySelector('.mask-ghost')
        return !ghost || getComputedStyle(ghost).visibility !== 'hidden'
      })
    })
}

/** 断言这一句**揭开了**：没有色块，而且整句文字读得出来 */
async function expectRevealed(page: Page, index: number) {
  const sentence = page.getByTestId('sentence').nth(index)
  await expect(sentence.getByTestId('masked-word')).toHaveCount(0)
  expect(await visuallyRevealed(page, index), `第 ${index} 句本该揭开`).toBe(true)
  // 选得中、读得出 = 用户真的看得见
  const text = await sentence.evaluate((el) => el.textContent ?? '')
  expect(text.trim().length).toBeGreaterThan(0)
}

/** 断言这一句**仍然遮着**：有色块，而且那些字确实藏着 */
async function expectMasked(page: Page, index: number) {
  const sentence = page.getByTestId('sentence').nth(index)
  await expect(sentence.getByTestId('masked-word').first()).toBeVisible()
  expect(await visuallyRevealed(page, index), `第 ${index} 句本该还遮着`).toBe(false)
}

/** 开到「边听边揭」+ 指定比例 */
async function openReveal(page: Page, ratio: 50 | 100 = 100): Promise<void> {
  await load(page)
  await page.getByTestId('mask-mode-reveal').click()
  await page.getByTestId(`mask-ratio-${ratio}`).click()
}

/**
 * 确保播放器正在播。
 *
 * **不能无脑点 `play-toggle`**：它是个开关，点全文里的句子之后播放器
 * 已经在播了，再点一下反而暂停——这条坑让四条用例一起超时过一次。
 */
async function ensurePlaying(page: Page): Promise<void> {
  const toggle = page.getByTestId('play-toggle')
  if ((await toggle.getAttribute('data-playing')) !== 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('data-playing', 'true')
}

/**
 * 把播放头挪到第 index 句快结束的地方并播起来。
 *
 * 真实字幕里一句可能长达十几秒（这份替身的第 1 句就有 17 秒），
 * 从头播等它自己到末尾会把用例拖超时。
 *
 * ⚠️ **落点必须真的在这一句里面**。进度条的 step 是 1000，`seekTo` 会向下
 * 取整——`end - 1200` 算出来 113829、取整成 113000，而这一句从 113159 才开始，
 * 于是落进了**上一句**，跟读停在上一句末尾，用例验的完全是另一回事。
 * M1 踩过同一个坑（§3.8 ⑥ 那条 sticky 用例）。所以这里自己量一遍，
 * 落在外面就当场报错，而不是继续跑出一个看起来合理的结果。
 */
async function playToEndOf(page: Page, index: number, leadMs = 1200): Promise<void> {
  const t = await unitTime(page, index)
  const landed = await seekTo(page, Math.max(t.start + 1000, t.end - leadMs))
  expect(
    landed,
    `落点 ${landed} 不在第 ${index} 句 [${t.start}, ${t.end}) 里——进度条按 1000ms 取整，` +
      `这一句太短或者 leadMs 太大`,
  ).toBeGreaterThanOrEqual(t.start)
  expect(landed).toBeLessThan(t.end)
  await ensurePlaying(page)
}

/** 第 index 句的起止时间 */
async function unitTime(page: Page, index: number): Promise<{ start: number; end: number }> {
  const el = page.getByTestId('sentence').nth(index)
  return {
    start: Number(await el.getAttribute('data-start-ms')),
    end: Number(await el.getAttribute('data-end-ms')),
  }
}

test.describe('边听边揭 · 普通播放', () => {
  test('一句播完就揭开这一句，后面的仍然遮着', async ({ window }) => {
    await openReveal(window)
    await expectMasked(window, 0)
    await expectMasked(window, 1)

    // 从第 0 句快结束的地方连续播过去
    await playToEndOf(window, 0)

    await expect
      .poll(() => visuallyRevealed(window, 0), { timeout: 10_000 })
      .toBe(true)
    await expectRevealed(window, 0)

    await window.getByTestId('play-toggle').click() // 暂停，别让它继续往下揭
    await expectMasked(window, 2)
  })


  /** 边界 2：播到一半按暂停再继续，这一句照常揭开 */
  test('句子播到一半暂停再继续，照常揭开', async ({ window }) => {
    await openReveal(window)

    await playToEndOf(window, 0, 2500)

    // 停在这一句中间
    await window.waitForTimeout(600)
    await window.getByTestId('play-toggle').click()
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
    // 停着的时候不该揭开（还没播完）
    await expectMasked(window, 0)

    // 停一会儿再继续——暂停期间位置不动，不能被当成"跳转"而漏揭
    await window.waitForTimeout(1200)
    await window.getByTestId('play-toggle').click()

    await expect.poll(() => visuallyRevealed(window, 0), { timeout: 10_000 }).toBe(true)
  })

  /**
   * 边界 1：最后一句一直播到视频结束。
   *
   * 最后一句的 `endMs` 可能**不小于**视频总长，永远等不到"播放位置超过它"
   * 的那一跳——不把右边界放开到 +∞ 的话，这一句永远揭不开。
   * 这份替身的末句结束于 214000，而假播放器总长 212000，专门复现这个。
   */
  test.describe('最后一句顶到视频结尾', () => {
    test.use({ fixtureCaptions: TAIL_CAPTIONS_FIXTURE })

    test('播到视频结束时，最后一句也会揭开', async ({ window }) => {
      await openReveal(window)

      const count = await window.getByTestId('sentence').count()
      const last = count - 1
      await expectMasked(window, last)

      const duration = Number(await window.getByTestId('seek').getAttribute('max'))
      const t = await unitTime(window, last)
      // 前提：这一句的句末确实够不着（否则这条用例验的不是那个边界）
      expect(t.end, '末句没有超出视频总长，这条用例验不到那个边界').toBeGreaterThan(duration)

      await seekTo(window, Math.max(0, duration - 2500))
      await ensurePlaying(window)

      // 播到结尾（假播放器到头会报 ended）
      await expect(
        window.locator('[data-testid="player-status"][data-status="ended"]'),
      ).toBeVisible({ timeout: 15_000 })

      await expect.poll(() => visuallyRevealed(window, last), { timeout: 5000 }).toBe(true)
      await expectRevealed(window, last)
    })

    /** 拖到结尾不算听过：seek 把连续性打断了 */
    test('直接拖到结尾不会揭开最后一句', async ({ window }) => {
      await openReveal(window)
      const last = (await window.getByTestId('sentence').count()) - 1

      const duration = Number(await window.getByTestId('seek').getAttribute('max'))
      await seekTo(window, duration)
      await window.waitForTimeout(800)

      await expectMasked(window, last)
    })
  })

  test('往后拖跳过的句子仍然遮着；往回拖已揭开的保持揭开', async ({ window }) => {
    await openReveal(window)

    // 先正常播完第 0 句
    await playToEndOf(window, 0)
    await expect.poll(() => visuallyRevealed(window, 0), { timeout: 10_000 }).toBe(true)
    await window.getByTestId('play-toggle').click()

    // 往后拖，跨过好几句
    const target = await unitTime(window, 6)
    await seekTo(window, target.end + 500)
    await window.waitForTimeout(600)
    for (const i of [1, 2, 3, 4, 5, 6]) await expectMasked(window, i)

    // 往回拖，已经揭开的那一句还开着
    await seekTo(window, 0)
    await window.waitForTimeout(400)
    await expectRevealed(window, 0)
  })

  test('点全文里某一句跳过去，那一句不立刻揭开；播完才揭', async ({ window }) => {
    await openReveal(window)

    await window.getByTestId('sentence').nth(3).click()
    await window.waitForTimeout(400)
    // 点它是想练它，马上摊开答案等于白点
    await expectMasked(window, 3)
    // 中间跳过的也没揭
    await expectMasked(window, 1)

    // 让它播完
    await playToEndOf(window, 3)
    await expect.poll(() => visuallyRevealed(window, 3), { timeout: 10_000 }).toBe(true)
  })
})

test.describe('边听边揭 · 跟读模式', () => {
  test('停在句末时仍然遮着，按「继续」才揭开', async ({ window }) => {
    await openReveal(window)
    await window.getByTestId('shadow-toggle').click()

    await window.getByTestId('sentence').nth(1).click()
    const bar = window.getByTestId('shadow-bar')
    await expect(bar).toHaveAttribute('data-index', '1')

    // 挪到这一句快结束的地方再等它停（这份替身的第 1 句有 17 秒，从头等会超时）
    await playToEndOf(window, 1)
    await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })
    // 还没跟读完 —— 绝不能提前揭开
    await expectMasked(window, 1)

    await window.getByTestId('shadow-continue').click()
    await expectRevealed(window, 1)
    // 下一句还遮着
    await expectMasked(window, 2)
  })

  test('「重复本句」不揭开', async ({ window }) => {
    await openReveal(window)
    await window.getByTestId('shadow-toggle').click()

    await window.getByTestId('sentence').nth(1).click()
    const bar = window.getByTestId('shadow-bar')
    await playToEndOf(window, 1)
    await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })

    // 「重复本句」= 回到这一句开头重播，不算读完
    await window.getByTestId('shadow-repeat').click()
    await window.waitForTimeout(400)
    await expectMasked(window, 1)

    // 重复之后再播到末尾、按「继续」，照常揭开（不是被永久锁住了）
    await playToEndOf(window, 1)
    await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })
    await window.getByTestId('shadow-continue').click()
    await expectRevealed(window, 1)
  })

  /** 边界 3：一句播到一半切跟读开关，两个方向 */
  test('跟读开→关：这一句播完按普通播放规则揭开', async ({ window }) => {
    await openReveal(window)
    await window.getByTestId('shadow-toggle').click()

    // 停在第 1 句中间
    await playToEndOf(window, 1, 2500)
    await window.waitForTimeout(400)
    await expectMasked(window, 1)

    // 播到一半关掉跟读
    await window.getByTestId('shadow-toggle').click()
    await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-mode', 'false')

    // 继续播完这一句 → 按普通播放规则揭开
    await expect.poll(() => visuallyRevealed(window, 1), { timeout: 10_000 }).toBe(true)
  })

  test('跟读关→开：这一句按跟读规则停下，不提前揭开', async ({ window }) => {
    await openReveal(window)

    // 普通播放，停在第 1 句中间
    await playToEndOf(window, 1, 2500)
    await window.waitForTimeout(400)

    // 播到一半打开跟读
    await window.getByTestId('shadow-toggle').click()
    const bar = window.getByTestId('shadow-bar')
    await expect(bar).toHaveAttribute('data-index', '1')

    // 它应该停在这一句末尾等跟读，而不是揭开
    await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })
    await expectMasked(window, 1)

    await window.getByTestId('shadow-continue').click()
    await expectRevealed(window, 1)
  })

  /**
   * **最后一句按「继续」也要揭开。**
   *
   * 这条钉的是"揭开挂在 `shadowContinue` 自己身上，而不是挂在 `goToUnit` 上"
   * 这个决定：`shadowContinue` 在"已经是最后一句"时走的是**提前 return、
   * 根本不调 `goToUnit`** 那个分支。挂到 `goToUnit` 的 `!sticky` 上看起来
   * 更省事，跑其余用例也全绿——**只有最后一句会漏揭**。
   */
  test.describe('最后一句', () => {
    /*
      刻意**用默认替身**，不用 TAIL_CAPTIONS_FIXTURE：那一份的末句结束时间
      超出视频总长，而跟读模式靠 `currentMs >= endMs` 判断句末——够不着，
      于是它根本停不下来（见本期的范围外发现）。那条边界归普通播放那一组验。
    */
    test('跟读到最后一句，按「继续」也会揭开它', async ({ window }) => {
      await openReveal(window)
      await window.getByTestId('shadow-toggle').click()

      const last = (await window.getByTestId('sentence').count()) - 1
      await window.getByTestId('sentence').nth(last).click()

      const bar = window.getByTestId('shadow-bar')
      await expect(bar).toHaveAttribute('data-index', String(last))
      await playToEndOf(window, last)
      await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })
      await expectMasked(window, last)

      // 这一下走的是 nextUnitIndex 返回 -1 的那个分支
      await window.getByTestId('shadow-continue').click()
      await expect(bar).toHaveAttribute('data-index', '-1')
      await expectRevealed(window, last)
    })
  })

  /**
   * **视频播完时，最后一句也要停下来等跟读**（2026-10-11 修）。
   *
   * 原先那支要求 `currentMs >= endMs` **且** `status === 'playing'`，
   * 末句上两条会一起落空——跟读在最后一句上一声不响地不停。
   * 两种成因各一份替身：句末在总长**之外**、句末只早 **1ms**。
   */
  for (const [label, fixture] of [
    ['句末在视频总长之外', TAIL_CAPTIONS_FIXTURE],
    ['句末只比总长早 1ms（轮询看不见）', TAIL_EARLY_CAPTIONS_FIXTURE],
  ] as const) {
    test.describe(`视频播完时的最后一句 · ${label}`, () => {
      test.use({ fixtureCaptions: fixture })

      test('停下来等跟读，而且不提前揭开', async ({ window }) => {
        await openReveal(window)
        await window.getByTestId('shadow-toggle').click()

        const last = (await window.getByTestId('sentence').count()) - 1
        const t = await unitTime(window, last)
        const duration = Number(await window.getByTestId('seek').getAttribute('max'))

        await seekTo(window, Math.max(t.start, duration - 2500))
        await ensurePlaying(window)

        // 视频播完
        await expect(
          window.locator('[data-testid="player-status"][data-status="ended"]'),
        ).toBeVisible({ timeout: 15_000 })

        const bar = window.getByTestId('shadow-bar')
        await expect(bar).toHaveAttribute('data-index', String(last))
        await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 5000 })
        // 还没跟读完 —— 不能提前揭开
        await expectMasked(window, last)
      })

      /**
       * 按「继续」揭开最后一句，但**不许重播**。
       *
       * 真实的 YouTube 播放器在 ENDED 状态下收到播放指令会从头开始放
       * （假播放器不会，所以这条断言盯的是"有没有调 play()"的后果：
       * 位置还在结尾、状态还是播完）。
       */
      test('按「继续」揭开最后一句，位置停在结尾、没有回到 0', async ({ window }) => {
        await openReveal(window)
        await window.getByTestId('shadow-toggle').click()

        const last = (await window.getByTestId('sentence').count()) - 1
        const t = await unitTime(window, last)
        const duration = Number(await window.getByTestId('seek').getAttribute('max'))
        await seekTo(window, Math.max(t.start, duration - 2500))
        await ensurePlaying(window)

        const bar = window.getByTestId('shadow-bar')
        await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })

        await window.getByTestId('shadow-continue').click()

        await expectRevealed(window, last)
        await expect(bar).toHaveAttribute('data-index', '-1')
        // 没有从头重播：位置还在结尾，状态还是播完
        await expect(
          window.locator('[data-testid="player-status"][data-status="ended"]'),
        ).toBeVisible()
        const cur = Number(await window.getByTestId('controls').getAttribute('data-current-ms'))
        expect(cur).toBeGreaterThan(duration - 1000)

        // 再等一会儿也不会连锁推进 / 连锁揭开
        await window.waitForTimeout(1000)
        await expect(bar).toHaveAttribute('data-index', '-1')
        for (let i = 0; i < last; i++) await expectMasked(window, i)
      })
    })
  }

  /**
   * 播完之后**关掉跟读模式**同样不许重播。
   *
   * `setShadowMode(false)` 里有一行"是跟读停下的就自动续播"，
   * 和「继续」那处是同一类：停在结尾时它会把整个视频倒回去重放。
   */
  test.describe('播完后关掉跟读也不重播', () => {
    test.use({ fixtureCaptions: TAIL_CAPTIONS_FIXTURE })

    test('停在结尾时关掉跟读：揭开最后一句，位置不回 0', async ({ window }) => {
      await openReveal(window)
      await window.getByTestId('shadow-toggle').click()

      const last = (await window.getByTestId('sentence').count()) - 1
      const t = await unitTime(window, last)
      const duration = Number(await window.getByTestId('seek').getAttribute('max'))
      await seekTo(window, Math.max(t.start, duration - 2500))
      await ensurePlaying(window)

      await expect(window.getByTestId('shadow-bar')).toHaveAttribute('data-paused', 'true', {
        timeout: 15_000,
      })

      await window.getByTestId('shadow-toggle').click()

      await expectRevealed(window, last)
      await expect(
        window.locator('[data-testid="player-status"][data-status="ended"]'),
      ).toBeVisible()
      const cur = Number(await window.getByTestId('controls').getAttribute('data-current-ms'))
      expect(cur, '视频倒回去重播了').toBeGreaterThan(duration - 1000)
    })
  })

  /**
   * 回归：普通视频（末句远早于总长）不受这支旁路影响。
   *
   * 拖到视频最末尾时 `findActiveUnitIndex` 找的是"最后一个 startMs <= ms"，
   * 所以当前句会落到**最后一个单元**（不是第 0 句）。即便如此也连锁不起来：
   * 最后一个单元的 `nextUnitIndex` 返回 -1，`shadowIndex >= 0` 那道闸随即关死。
   */
  test('拖到视频最末尾不会连锁揭开（末句远早于总长的普通视频）', async ({ window }) => {
    await openReveal(window)
    await window.getByTestId('shadow-toggle').click()

    const count = await window.getByTestId('sentence').count()
    const last = count - 1
    const t = await unitTime(window, last)
    const duration = Number(await window.getByTestId('seek').getAttribute('max'))
    // 前提：这份替身的末句确实远早于总长（否则验的不是这个回归）
    expect(duration - t.end).toBeGreaterThan(10_000)

    await seekTo(window, duration)
    await window.waitForTimeout(1500)

    // 一句都没被揭开
    for (const i of [0, 1, 2, last]) await expectMasked(window, i)
  })

  test('正停在句末时关掉跟读模式：那一句算播完了，揭开', async ({ window }) => {
    await openReveal(window)
    await window.getByTestId('shadow-toggle').click()

    await window.getByTestId('sentence').nth(1).click()
    const bar = window.getByTestId('shadow-bar')
    await playToEndOf(window, 1)
    await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })
    await expectMasked(window, 1)

    /**
     * 这一句整句已经播完了，只是停着等跟读。关掉跟读模式之后播放头
     * 已经越过它的句末，普通播放那条"越过句末才揭"的规则再也轮不到它——
     * 不补这一下它会永远遮着。
     */
    await window.getByTestId('shadow-toggle').click()
    await expectRevealed(window, 1)
  })
})

test.describe('边听边揭 · 换人附和不停的单元', () => {
  test.use({ fixtureCaptions: SPEAKER_CHANGE_FIXTURE, fixtureSource: 'auto' })

  test('不停的单元播过去就揭开，和普通播放一致', async ({ window }) => {
    await openReveal(window)
    await window.getByTestId('shadow-toggle').click()

    // 找第一句"换人开头 + ≤2 词"的附和（M1 定的那条规则：这种不停）
    const idx = await window.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-testid="sentence"]')]
      const el = nodes.find(
        (n) =>
          n.getAttribute('data-speaker-change') === 'true' &&
          (n.textContent ?? '').trim().split(/\s+/).filter(Boolean).length <= 2,
      )
      return el ? Number(el.getAttribute('data-index')) : -1
    })
    expect(idx, '这份替身里没有换人附和，用例验不到东西').toBeGreaterThan(0)
    await expectMasked(window, idx)

    // 从前一句进来，让跟读自动推进到这个附和并直接播过去
    await window.getByTestId('sentence').nth(idx - 1).click()
    const bar = window.getByTestId('shadow-bar')
    await playToEndOf(window, idx - 1)
    await expect(bar).toHaveAttribute('data-paused', 'true', { timeout: 15_000 })
    await window.getByTestId('shadow-continue').click()

    // 附和不停、直接播过去 → 揭开
    await expect.poll(() => visuallyRevealed(window, idx), { timeout: 15_000 }).toBe(true)
    await expectRevealed(window, idx)
  })
})

test.describe('边听边揭 · 揭开记录', () => {
  /** 播完第 0 句，返回"它确实揭开了" */
  async function revealFirst(page: Page) {
    await playToEndOf(page, 0)
    await expect.poll(() => visuallyRevealed(page, 0), { timeout: 10_000 }).toBe(true)
    await page.getByTestId('play-toggle').click()
  }

  test('切比例时保留（已揭开的句子不受新比例影响）', async ({ window }) => {
    await openReveal(window, 100)
    await revealFirst(window)

    await window.getByTestId('mask-ratio-50').click()
    await expectRevealed(window, 0)
    await expectMasked(window, 2)

    await window.getByTestId('mask-ratio-100').click()
    await expectRevealed(window, 0)
  })

  test('切到不遮盖再切回边听边揭，记录保留', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await window.getByTestId('mask-mode-none').click()
    await expectRevealed(window, 0)
    await expectRevealed(window, 2)

    await window.getByTestId('mask-mode-reveal').click()
    await expectRevealed(window, 0)
    // 没听过的那些回到遮着
    await expectMasked(window, 2)
  })

  /**
   * 「不遮盖」期间播过去的句子**不记**进揭开记录：
   * 不然用户在不遮盖下看完整个视频，再切到边听边揭会发现整篇已经全开了。
   */
  test('不遮盖期间播过去的句子，切回边听边揭后仍然遮着', async ({ window }) => {
    await load(window)
    await expect(window.getByTestId('mask-mode-none')).toHaveAttribute('data-on', 'true')

    await playToEndOf(window, 0)
    await window.waitForTimeout(2000)
    await window.getByTestId('play-toggle').click()

    await window.getByTestId('mask-mode-reveal').click()
    await expectMasked(window, 0)
  })

  test('重新加载同一个视频，全部重新遮上', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await load(window)
    await expectMasked(window, 0)
  })

  test('从视频库点开，也清空揭开记录', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)

    await window
      .locator('[data-testid="library-item"][data-video-id="UF8uR6Z6KLc"]')
      .getByTestId('library-open')
      .click()
    await expect(window.locator('[data-testid="transcript"][data-status="ready"]')).toBeVisible()

    await expectMasked(window, 0)
  })

  /**
   * 已经揭开过几句之后切到「始终遮盖」：**全都重新遮上**。
   *
   * §4B.3：始终遮盖"不自动揭开，想看答案时切到「不遮盖」"——
   * 它的含义就是字面的"全部"，不该因为之前在边听边揭下听过就露出来。
   * 记录本身保留（切回边听边揭还在），只是这个模式不看它。
   */
  test('切到「始终遮盖」时，之前揭开的也重新遮上', async ({ window }) => {
    await openReveal(window)
    await revealFirst(window)
    await expectRevealed(window, 0)

    await window.getByTestId('mask-mode-all').click()
    await expectMasked(window, 0)

    // 记录没丢：切回边听边揭，那一句还是开着的
    await window.getByTestId('mask-mode-reveal').click()
    await expectRevealed(window, 0)
  })

  test('「始终遮盖」下播完整段也一句都不揭开', async ({ window }) => {
    await load(window)
    await window.getByTestId('mask-mode-all').click()

    await playToEndOf(window, 0)
    await window.waitForTimeout(2500)
    await window.getByTestId('play-toggle').click()

    await expectMasked(window, 0)
    await expectMasked(window, 1)
  })

  test('已揭开的句子整句可查词，没揭开的仍然不出按钮', async ({ window }) => {
    await openReveal(window, 50)
    await revealFirst(window)

    const trigger = window.getByTestId('lookup-trigger')

    // 揭开了的那一句：整句选中照常出按钮
    await selectWholeSentence(window, 0)
    await expect(trigger).toBeVisible()

    // 还遮着的那一句：跨过色块的选区不出按钮
    await selectWholeSentence(window, 2)
    await expect(trigger).toHaveCount(0)
  })

  test('揭开的句子在卡片「原句」里也是完整的', async ({ window }) => {
    await openReveal(window, 50)
    await revealFirst(window)

    await selectWord(window, 'plain', 0)
    await window.getByTestId('lookup-trigger').click()
    await expect(window.getByTestId('lookup-card')).toHaveAttribute('data-status', 'ready')

    const context = window.getByTestId('lookup-context')
    await expect(context).toBeVisible()
    // 这一句已经揭开了，卡片上不该还盖着
    expect(await context.evaluate((el) => el.querySelectorAll('.mask').length)).toBe(0)
  })
})
