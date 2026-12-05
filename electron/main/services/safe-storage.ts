import { safeStorage } from 'electron'
import type { Cipher } from './keystore'

/**
 * Keystore 的真实加密后端。单独一个文件，因为它 import 了 electron——
 * keystore.ts 本身保持纯净才能在 vitest 里直接测。
 */
export const safeStorageCipher: Cipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (data) => safeStorage.decryptString(data),
}
