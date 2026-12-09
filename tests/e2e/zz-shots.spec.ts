import { clickWord, playToEndOf, test, waitReady } from './fixtures'

/** 临时：给自己看效果用，不提交 */
const DIR = '/private/tmp/claude-501/s/064002884109/scratchpad/shots-play'
const URL = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc'

test.describe('x', () => {
  test.use({ llmConfigured: false })
  test(`lookup shots`, async ({ app, window }) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1440, 960)
    })
    await waitReady(window)
    await window.getByTestId('url-input').fill(URL)
    await window.getByTestId('load-button').click()
    await window.locator('[data-testid="transcript"][data-status="ready"]').waitFor()
    await playToEndOf(window, 1)
    await clickWord(window, 'honored')
    await window.waitForTimeout(300)
    await window.screenshot({ path: `${DIR}/lookup.png` })
  })
})
