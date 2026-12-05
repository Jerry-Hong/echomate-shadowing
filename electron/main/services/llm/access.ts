import type { LlmSettingsView } from '@shared/types'
import type { Db } from '../db'
import { Keystore } from '../keystore'
import { safeStorageCipher } from '../safe-storage'
import { readLlmSettings } from '../settings'
import { resolveApiKey, resolveLlmSettings } from './config'
import { createLlmProvider } from './createProvider'
import type { LlmProvider } from './types'

/**
 * BYOK 配置 + 密钥的**唯一**取用口。
 *
 * 为什么非要收成一个类：查词和补标点是两条独立的 IPC，各自"按同样的步骤"
 * 解析设置、读 keystore、建 provider。两份等价的代码永远只是暂时等价——
 * 哪天其中一条少读一个环境变量、或者 keystore 指到了别的目录，
 * 表现就是"查词好好的，补标点死活不跑"，而且两边看起来都对。
 *
 * ⚠️ 安全边界不变：key 只在这个类里出现，`view()` 回给渲染进程的
 * 永远只有 keySource（配没配、从哪儿来），不含 key 本身。
 */
export class LlmAccess {
  private readonly keystore: Keystore

  constructor(userDataDir: string) {
    this.keystore = new Keystore(userDataDir, safeStorageCipher)
  }

  /** 合并"存的 + 环境变量"，拿到这次真正要用的配置和 key */
  private resolve(db: Db) {
    const settings = resolveLlmSettings(readLlmSettings(db))
    const { key, source } = resolveApiKey(settings.provider, this.keystore.read())
    return { settings, key, source }
  }

  /** 回给渲染进程的配置视图：**不含 key** */
  view(db: Db): LlmSettingsView {
    const { settings, source } = this.resolve(db)
    return { ...settings, keySource: source, secureStorage: this.keystore.available() }
  }

  /**
   * 建一个 provider。
   * @throws LlmError 没配 key / 配置不全时抛，调用方自己决定是报错还是降级。
   */
  provider(db: Db): LlmProvider {
    const { settings, key } = this.resolve(db)
    return createLlmProvider(settings, key)
  }

  /**
   * 延迟版：查词和补标点都传工厂而不是实例，
   * 这样命中本地缓存时根本不会走到"建 provider"这一步（也就不会误报没配 key）。
   */
  providerFactory(db: Db): () => LlmProvider {
    return () => this.provider(db)
  }

  /** @throws 安全存储不可用时抛，调用方要把这个如实告诉用户 */
  writeKey(key: string): void {
    this.keystore.write(key)
  }
}
