import { describe, expect, it } from 'vitest'
import { blockPasskeys } from '../../shared/passkey-block'
import { YOUTUBE_LOGIN_TITLE } from '../../shared/youtube-embed'

/**
 * 「登录 YouTube」小窗里让通行密钥请求立刻失败（shared/passkey-block.ts）。
 * 真窗口里的效果在端到端测试里验（tests/e2e/player-embed-error.spec.ts）；这里拿假的 navigator 验规则。
 */

/** 假的 CredentialsContainer：方法在原型上（和浏览器一样），记下真正交给"浏览器"的调用 */
function fakeWindow() {
  const calls: Array<[string, unknown]> = []
  class FakeCredentialsContainer {
    get(options?: unknown) {
      calls.push(['get', options])
      return Promise.resolve('browser-get')
    }
    create(options?: unknown) {
      calls.push(['create', options])
      return Promise.resolve('browser-create')
    }
    store(c: unknown) {
      calls.push(['store', c])
      return Promise.resolve('browser-store')
    }
  }
  const credentials = new FakeCredentialsContainer()
  const w = { navigator: { credentials }, DOMException } as unknown as typeof globalThis
  return { w, credentials, calls, proto: FakeCredentialsContainer.prototype }
}

const passkeyGet = { publicKey: { challenge: new Uint8Array(32), rpId: 'google.com' } }

async function rejection(p: Promise<unknown>): Promise<DOMException> {
  try {
    await p
  } catch (e) {
    return e as DOMException
  }
  throw new Error('没有被拒绝')
}

describe('登录小窗里不让用通行密钥', () => {
  it('带 publicKey 的 get / create：立刻拒绝，NotAllowedError（和用户在系统弹窗里点"取消"一样）', async () => {
    const { w, credentials, calls } = fakeWindow()
    expect(blockPasskeys(w)).toBe(true)

    const e1 = await rejection(credentials.get(passkeyGet))
    expect(e1).toBeInstanceOf(DOMException)
    expect(e1.name).toBe('NotAllowedError')
    const e2 = await rejection(credentials.create({ publicKey: { challenge: new Uint8Array(8) } }))
    expect(e2.name).toBe('NotAllowedError')
    // 输入框自动填充式的（conditional）也一样
    const e3 = await rejection(credentials.get({ ...passkeyGet, mediation: 'conditional' }))
    expect(e3.name).toBe('NotAllowedError')
    // 一个都没交给浏览器（交过去的话就又是一直挂着）
    expect(calls).toEqual([])
  })

  it('不带 publicKey 的（记住的密码等）原样交给浏览器，this 和参数不变', async () => {
    const { w, credentials, calls } = fakeWindow()
    blockPasskeys(w)
    await expect(credentials.get({ password: true })).resolves.toBe('browser-get')
    await expect(credentials.get()).resolves.toBe('browser-get')
    await expect(credentials.get({ publicKey: undefined, password: true })).resolves.toBe('browser-get')
    await expect(credentials.create({ password: { id: 'a', password: 'b' } })).resolves.toBe('browser-create')
    // 别的方法不动
    await expect(credentials.store('x')).resolves.toBe('browser-store')
    expect(calls.map((c) => c[0])).toEqual(['get', 'get', 'get', 'create', 'store'])
    expect(calls[0][1]).toEqual({ password: true })
  })

  it('改在原型上：页面从原型上拿方法、换个 this 调也拦得住；名字还是 get / create', async () => {
    const { w, credentials, proto } = fakeWindow()
    blockPasskeys(w)
    const get = (proto as unknown as { get: (o: unknown) => Promise<unknown> }).get
    expect((await rejection(get.call(credentials, passkeyGet))).name).toBe('NotAllowedError')
    expect(credentials.get.name).toBe('get')
    expect(credentials.create.name).toBe('create')
  })

  it('没有 navigator.credentials（不该出现的环境）：什么都不做，不抛错', () => {
    expect(blockPasskeys({ navigator: {} } as unknown as typeof globalThis)).toBe(false)
  })

  it('函数是自包含的：转成源码、在别处重新造出来照样能用（preload 就是这样把它送进网页的）', async () => {
    const rebuilt = new Function(`return (${blockPasskeys.toString()})`)() as typeof blockPasskeys
    const { w, credentials } = fakeWindow()
    expect(rebuilt(w)).toBe(true)
    expect((await rejection(credentials.get(passkeyGet))).name).toBe('NotAllowedError')
    await expect(credentials.get({ password: true })).resolves.toBe('browser-get')
  })

  it('小窗标题带着提示，而且短', () => {
    expect(YOUTUBE_LOGIN_TITLE).toContain('登录 YouTube')
    expect(YOUTUBE_LOGIN_TITLE).toContain('通行密钥')
    expect(YOUTUBE_LOGIN_TITLE.length).toBeLessThanOrEqual(30)
  })
})
