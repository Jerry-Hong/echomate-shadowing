/**
 * 「登录 YouTube」小窗里不让网页用通行密钥（passkey）。
 *
 * ## 为什么
 *
 * 2026-12 真机：用户在小窗里登录 Google，停在「Verifying it's you… Complete sign-in using your passkey」，一直不动。
 * Electron 没有 Chrome 那套通行密钥的界面，也没接上系统的通行密钥（iCloud 钥匙串 / 手机扫码）：
 * 实测（Electron 44，隐藏探针）`isUserVerifyingPlatformAuthenticatorAvailable()` 是 false，
 * `navigator.credentials.get({ publicKey })` 发出去以后**既不弹任何东西、也不失败**，就那么一直挂着。
 * Google 等不到结果，页面也就一直停在那句话上。
 *
 * 这里让这类请求**立刻失败**，失败的样子和用户在系统弹窗里点了「取消」一样（`NotAllowedError`）。
 * Google 收到"取消"就会给出「换一种方式」（密码、手机提示、验证码……）。
 *
 * ## 拦什么、不拦什么
 *
 *   · `navigator.credentials.get / create` 的参数里带 `publicKey`（通行密钥 / 安全密钥，
 *     包括 `mediation: 'conditional'` 那种输入框自动填充式的）→ 立刻拒绝；
 *   · 不带 `publicKey` 的（比如浏览器记住的密码 `password: true`）→ 原样交给浏览器。
 *
 * 代价：插在电脑上的实体安全密钥在这个小窗里也用不了（原来它也没有任何提示界面，同样是干挂着）。
 *
 * ## 怎么用
 *
 * 只给登录小窗用：它的 preload（electron/preload/youtube-login.ts）在**每个页面、每个 iframe 的网页脚本之前**
 * 用 `contextBridge.executeInMainWorld` 把这个函数放到网页自己的世界里跑一遍。主窗口、播放器的 iframe 都不经过这里。
 *
 * **这个函数会被序列化成源码送进网页**：函数体里不能引用本文件里的任何别的东西（常量也不行），
 * 只能用参数和全局对象。单元测试（tests/unit/passkey-block.test.ts）拿假的 navigator 直接验它的行为。
 */
export function blockPasskeys(w: typeof globalThis = globalThis): boolean {
  const creds = w.navigator && w.navigator.credentials
  if (!creds) return false
  // 改在原型上：页面拿 navigator.credentials.get 还是 CredentialsContainer.prototype.get 都是这一个
  const proto = Object.getPrototypeOf(creds) as Record<string, unknown>
  const message =
    'Passkeys are not available in this window. Choose another way to sign in. (通行密钥在这个窗口里用不了，请换一种方式登录)'
  const wantsPasskey = (options: unknown): boolean =>
    typeof options === 'object' && options !== null && (options as { publicKey?: unknown }).publicKey != null

  for (const name of ['get', 'create'] as const) {
    const original = proto[name]
    if (typeof original !== 'function') continue
    // 用计算属性名造函数：名字仍是 get / create，和原来的一样
    const replacement = {
      [name](this: unknown, ...args: unknown[]): Promise<unknown> {
        if (wantsPasskey(args[0])) {
          return Promise.reject(new w.DOMException(message, 'NotAllowedError'))
        }
        return (original as (...a: unknown[]) => Promise<unknown>).apply(this, args)
      },
    }[name]
    const desc = Object.getOwnPropertyDescriptor(proto, name)
    Object.defineProperty(proto, name, {
      configurable: desc ? desc.configurable : true,
      enumerable: desc ? desc.enumerable : true,
      writable: desc ? desc.writable : true,
      value: replacement,
    })
  }
  return true
}
