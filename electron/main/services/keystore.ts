import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * API key 的本机加密存储（TDD ADR-5 安全部分）。
 *
 * 三条硬约束，代码结构就是为它们服务的：
 *   1. key 不写死在代码里 —— 只从这里或环境变量来。
 *   2. key 不进日志 —— 本文件不 console 任何东西；解密失败也只返回 null。
 *   3. key 只在主进程用 —— 这个模块只被主进程 import，IPC 层从不把它回传渲染进程。
 *
 * 落盘的是 safeStorage 加密后的密文（macOS 走钥匙串）。
 * 加密不可用时**拒绝落盘**而不是退回明文——明文存 key 比不存更糟。
 *
 * 不 import electron，safeStorage 以 Cipher 注入，这样能单测。
 */

export interface Cipher {
  available(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
}

export const KEY_FILE = 'llm-key.bin'

export class Keystore {
  private readonly file: string

  constructor(
    userDataDir: string,
    private readonly cipher: Cipher,
  ) {
    this.file = join(userDataDir, KEY_FILE)
  }

  available(): boolean {
    return this.cipher.available()
  }

  /** 读出明文 key；没有、或解密不了（换了机器/钥匙串）都返回 null */
  read(): string | null {
    if (!existsSync(this.file) || !this.cipher.available()) return null
    try {
      const plain = this.cipher.decrypt(readFileSync(this.file))
      return plain.trim() ? plain : null
    } catch {
      // 密文对不上就当没配。这里绝不能把异常内容打出来。
      return null
    }
  }

  has(): boolean {
    return this.read() !== null
  }

  /** @throws 加密不可用时抛，调用方要把这个如实告诉用户 */
  write(key: string): void {
    const value = key.trim()
    if (!value) {
      this.clear()
      return
    }
    if (!this.cipher.available()) {
      throw new Error('本机的安全存储不可用，拒绝把 API key 明文落盘。请改用环境变量配置。')
    }
    mkdirSync(dirname(this.file), { recursive: true })
    // 0o600：只有当前用户能读
    writeFileSync(this.file, this.cipher.encrypt(value), { mode: 0o600 })
  }

  clear(): void {
    rmSync(this.file, { force: true })
  }
}
