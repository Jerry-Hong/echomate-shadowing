import { existsSync } from 'node:fs'
import { expect, loadVideo, positionMs, shoot, test, unhover } from './fixtures'

/**
 * M2 播放能力的 E2E。跑在假播放器上：离线、确定性、几秒跑完。
 * 假播放器按真实时钟推进，所以"点播放进度真的在走""暂停后真的停住"
 * 这些是被真验证的，只是不依赖 YouTube。
 * 真实 YouTube 播放见 player-live.spec.ts（npm run e2e:live）。
 */

const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test('非法链接给出明确提示，且不会进入播放状态', async ({ window }) => {
  await window.getByTestId('url-input').fill('https://vimeo.com/12345')
  await window.getByTestId('load-button').click()

  await expect(window.getByTestId('player-error')).toContainText('YouTube')
  /*
    v2-M5 收尾：播放条从"不渲染"改成"**一直在、但禁用**"（交接包 §5）。
    所以这里验的不再是"有没有这个元素"，而是**它确实没法操作**——
    那才是这条用例一开始就想钉的东西（非法链接不能进入播放状态）。
    断言比原来的 toHaveCount(0) 更严：元素在，还得逐个确认点不动。
  */
  await expect(window.getByTestId('controls')).toHaveAttribute('data-empty', 'true')
  await expect(window.getByTestId('play-toggle')).toBeDisabled()
  await expect(window.getByTestId('seek')).toBeDisabled()
})

test('链接为空时加载按钮不可点', async ({ window }) => {
  await expect(window.getByTestId('load-button')).toBeDisabled()
  await window.getByTestId('url-input').fill(URL)
  await expect(window.getByTestId('load-button')).toBeEnabled()
})

test('粘贴链接后播放器就绪并显示视频 id', async ({ window }) => {
  await loadVideo(window, URL)

  await expect(window.locator('[data-testid="player-status"]')).toHaveAttribute(
    'data-video-id',
    'UF8uR6Z6KLc',
  )
  await expect(window.getByTestId('time-duration')).toHaveText('3:32')
  await expect(window.getByTestId('player-error')).toHaveCount(0)

  const shot = await shoot(window, 'player-ready')
  expect(existsSync(shot)).toBe(true)
})

test('点播放后进度真的在前进，再点暂停后真的停住', async ({ window }) => {
  await loadVideo(window, URL)
  expect(await positionMs(window)).toBe(0)

  await window.getByTestId('play-toggle').click()
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  await expect(window.getByTestId('status-label')).toHaveText('播放中')

  // 等进度越过 1 秒，证明它真的在走而不是状态标签变了而已
  await expect.poll(() => positionMs(window), { timeout: 5000 }).toBeGreaterThan(1000)

  await window.getByTestId('play-toggle').click()
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
  await expect(window.getByTestId('status-label')).toHaveText('已暂停')

  const atPause = await positionMs(window)
  await window.waitForTimeout(1000)
  // 暂停后不允许再前进（留 300ms 容差给最后一次轮询）
  expect(await positionMs(window)).toBeLessThanOrEqual(atPause + 300)
})

test('拖动进度条能跳转到指定位置', async ({ window }) => {
  await loadVideo(window, URL)

  await window.getByTestId('seek').fill('120000')
  await expect(window.getByTestId('time-current')).toHaveText('2:00')
  expect(await positionMs(window)).toBeGreaterThanOrEqual(119_000)

  // 跳转后继续播，位置应当从新起点往后走，而不是回到 0
  await window.getByTestId('play-toggle').click()
  await expect.poll(() => positionMs(window), { timeout: 5000 }).toBeGreaterThan(120_500)

  const shot = await shoot(window, 'player-playing')
  expect(existsSync(shot)).toBe(true)
})

test('空格键切换播放/暂停', async ({ window }) => {
  await loadVideo(window, URL)

  // 焦点先移出输入框，否则空格应该是打空格而不是播放
  await window.getByTestId('player-stage').click()
  await window.keyboard.press('Space')
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')

  await window.keyboard.press('Space')
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
})

test('在输入框里按空格不会触发播放', async ({ window }) => {
  await loadVideo(window, URL)

  await window.getByTestId('url-input').click()
  await window.keyboard.press('Space')
  await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
})

/**
 * 中列的空状态（v2-M5 收尾，交接包 §5）。
 *
 * 这一组之前**整个不存在**：没加载视频时播放条根本不渲染，于是
 * "没视频时点播放会怎样"连个可点的东西都没有，自然也没人验。
 * 现在整条一直画着（压暗 + 禁用），那条路就真的存在了——
 * 必须钉住它什么都不会做。
 */
test.describe('中列空状态（没加载视频）', () => {
  test('视频区是虚线空框 + 下沉底色，两行字都在', async ({ window }) => {
    const stage = window.getByTestId('player-stage')
    await expect(stage).toHaveAttribute('data-empty', 'true')

    await expect(window.getByTestId('stage-empty')).toContainText('粘贴链接后在这里播放')
    await expect(window.getByTestId('stage-empty')).toContainText('不下载视频，只抓字幕')

    await unhover(window) // BACKLOG #54
    /*
      颜色和边框用 poll 读（§7C ⑥）：读一次会抓到 .15s 过渡中间的值，
      量出来是个没人认识的中间色，而失败信息只说"颜色不对"。
    */
    await expect
      .poll(() =>
        stage.evaluate((el) => {
          const s = getComputedStyle(el)
          return { style: s.borderTopStyle, color: s.borderTopColor, bg: s.backgroundColor }
        }),
      )
      .toEqual({
        style: 'dashed',
        color: 'rgb(203, 211, 222)', // --line-strong #cbd3de
        bg: 'rgb(246, 248, 251)', // --surface-sunken #f6f8fb
      })
  })

  test('播放条在、整条压暗，而且每个控件都真的点不动', async ({ window }) => {
    // 不是"藏起来了"——空状态下用户要看得见这应用有哪些操作
    await expect(window.getByTestId('controls')).toBeVisible()
    await expect(window.getByTestId('controls')).toHaveAttribute('data-empty', 'true')

    // 压暗只是看得见的那一半
    await expect
      .poll(() => window.getByTestId('controls').evaluate((el) => getComputedStyle(el).opacity))
      .toBe('0.55')

    // 白底 + 1px 描边（交接包 §5）。中列透出 --bg，没有描边时这条白带
    // 在压暗状态下几乎看不出边界
    await unhover(window) // BACKLOG #54
    await expect
      .poll(() =>
        window.getByTestId('controls').evaluate((el) => {
          const s = getComputedStyle(el)
          return { style: s.borderTopStyle, color: s.borderTopColor }
        }),
      )
      .toEqual({ style: 'solid', color: 'rgb(223, 229, 238)' }) // --line #dfe5ee

    // 拦截那一半：靠控件自己的 disabled，不靠 CSS
    await expect(window.getByTestId('play-toggle')).toBeDisabled()
    await expect(window.getByTestId('seek')).toBeDisabled()
    await expect(window.getByTestId('time-current')).toHaveText('0:00')
    await expect(window.getByTestId('time-duration')).toHaveText('0:00')
  })

  test('硬点播放键 / 拖进度条都不触发任何动作，也不报错', async ({ window }) => {
    const consoleErrors: string[] = []
    window.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    /*
      `force: true` 绕过 Playwright 的可操作性检查，真的把鼠标事件打到那个
      位置上——正常的 `.click()` 遇到 disabled 元素会自己先报错，那样就只是
      在验 Playwright，而不是在验应用。
    */
    await window.getByTestId('play-toggle').click({ force: true })
    // 进度条再从 JS 这一侧推一把：disabled 的 input 不会派发 change，
    // 但这条路是"万一哪天 disabled 被去掉"时最先被走通的
    await window.getByTestId('seek').evaluate((el) => (el as HTMLInputElement).click())

    // 状态一动不动
    await expect(window.getByTestId('status-label')).toHaveText('等待链接')
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
    expect(await positionMs(window)).toBe(0)
    await expect(window.locator('[data-testid="player-status"][data-video-id=""]')).toBeVisible()
    // 播放器压根没被建出来
    await expect(window.getByTestId('player-stage').locator('iframe')).toHaveCount(0)

    expect(consoleErrors, `控制台报错：\n${consoleErrors.join('\n')}`).toEqual([])
    // 未捕获异常由 fixtures 在用例结束时统一抛出（window fixture 里的 pageerror）
  })

  test('没视频时按空格也不触发任何动作', async ({ window }) => {
    /*
      ⚠️ 先确认焦点**不在输入框里**。空格那个处理器对输入框是直接放行的
      （在 URL 栏里打空格就该是打空格），所以焦点要是落在 url-input 上，
      这条用例无论应用怎么写都会绿——它验的就成了"输入框豁免"，
      而不是"没视频时不动作"。
    */
    // 点 player-stage 而不是 stage-empty：播放器挂载点 `.mount` 是
    // absolute inset:0，盖在占位文字上面（它和占位是兄弟节点，
    // 不是父子），直接点占位会被它挡住。
    await window.getByTestId('player-stage').click()
    expect(
      await window.evaluate(() => document.activeElement?.tagName ?? ''),
      '焦点在输入框里，这条用例验不到想验的东西',
    ).not.toMatch(/^(INPUT|TEXTAREA)$/)

    /*
      ⚠️ 光验"状态没变"**验不到这件事**（破坏验证当场抓到的）：
      把处理器里那句 `if (!s.videoId) return` 删掉，这条用例照样全绿——
      因为没视频时 `toggle()` 走到 `adapter?.play()` 本来就是空操作，
      外面一点区别都看不出来。那样它钉住的是"没有副作用"，
      而不是"应用根本没插手这个按键"。

      有区别的地方是 **preventDefault**：带着那道闸时应用在 videoId 这一步
      就返回了，压根不会 preventDefault；闸没了就会。所以再挂一个监听器
      读 `defaultPrevented`——它**晚于**应用那个注册，所以跑在它后面。
    */
    await window.evaluate(() => {
      const seen: boolean[] = []
      ;(globalThis as unknown as { __space: boolean[] }).__space = seen
      // ⚠️ 这里必须写 globalThis：这个文件里的 `window` 是 Playwright 的
      // Page 夹具，在 evaluate 里会把类型指到错的东西上（typecheck 当场报错）
      globalThis.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.code === 'Space') seen.push(e.defaultPrevented)
      })
    })

    await window.keyboard.press('Space')

    expect(
      await window.evaluate(() => (globalThis as unknown as { __space: boolean[] }).__space),
      '没视频时应用不该插手空格键（它 preventDefault 了，说明那道闸没拦住）',
    ).toEqual([false])

    // 外在表现同样不许变
    await expect(window.getByTestId('status-label')).toHaveText('等待链接')
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'false')
    expect(await positionMs(window)).toBe(0)
  })

  /**
   * 上面那条的对照组：**有视频时它确实插手**。
   *
   * 没有这一条，上面的 `[false]` 在"空格处理器整个被删掉"时也成立——
   * 那就又变成了只证明"没出事"。
   */
  test('对照：有视频时空格键确实被应用接管', async ({ window }) => {
    await loadVideo(window, URL)
    await window.getByTestId('player-stage').click()

    await window.evaluate(() => {
      const seen: boolean[] = []
      ;(globalThis as unknown as { __space: boolean[] }).__space = seen
      // ⚠️ 这里必须写 globalThis：这个文件里的 `window` 是 Playwright 的
      // Page 夹具，在 evaluate 里会把类型指到错的东西上（typecheck 当场报错）
      globalThis.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.code === 'Space') seen.push(e.defaultPrevented)
      })
    })

    await window.keyboard.press('Space')

    expect(
      await window.evaluate(() => (globalThis as unknown as { __space: boolean[] }).__space),
    ).toEqual([true])
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  })

  test('加载视频后播放条恢复正常，空框也撤掉', async ({ window }) => {
    await loadVideo(window, URL)

    await expect(window.getByTestId('controls')).toHaveAttribute('data-empty', 'false')
    await expect(window.getByTestId('play-toggle')).toBeEnabled()
    await expect(window.getByTestId('seek')).toBeEnabled()
    await expect(window.getByTestId('time-duration')).toHaveText('3:32')
    // 描边和空状态时是同一条，不随状态变
    await unhover(window) // BACKLOG #54
    await expect
      .poll(() =>
        window.getByTestId('controls').evaluate((el) => getComputedStyle(el).borderTopStyle),
      )
      .toBe('solid')

    // 虚线框和那两行字都不能留下
    await expect(window.getByTestId('player-stage')).toHaveAttribute('data-empty', 'false')
    await expect(window.getByTestId('stage-empty')).toHaveCount(0)
    await expect
      .poll(() =>
        window.getByTestId('player-stage').evaluate((el) => getComputedStyle(el).borderTopStyle),
      )
      .toBe('none')

    // 恢复之后是真的能用，不只是属性变了
    await window.getByTestId('play-toggle').click()
    await expect(window.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true')
  })
})

test('换一个链接会重置进度，不会两个播放器同时跑', async ({ window }) => {
  await loadVideo(window, URL)
  await window.getByTestId('seek').fill('60000')
  expect(await positionMs(window)).toBeGreaterThan(0)

  await loadVideo(window, 'https://youtu.be/jNQXAC9IVRw')

  await expect(window.locator('[data-testid="player-status"]')).toHaveAttribute(
    'data-video-id',
    'jNQXAC9IVRw',
  )
  expect(await positionMs(window)).toBe(0)
  await expect(window.getByTestId('fake-player')).toHaveCount(1)
})

test('链接里的时间戳会被当作起播位置', async ({ window }) => {
  await loadVideo(window, `${URL}&t=1m30s`)
  await expect(window.getByTestId('time-current')).toHaveText('1:30')
})
