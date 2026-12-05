#!/usr/bin/env node
/**
 * 下载 / 更新 yt-dlp 二进制到 resources/bin。
 * YouTube 时不时会改动导致旧版 yt-dlp 抓不到字幕（ADR-2 风险），
 * 抓字幕开始失败时先跑这个。
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEST_DIR = join(ROOT, 'resources', 'bin')
const DEST = join(DEST_DIR, 'yt-dlp')

// macOS 独立二进制；换平台时对应 yt-dlp.exe / yt-dlp_linux
const URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos'

console.log(`下载 ${URL} ...`)
const res = await fetch(URL, { redirect: 'follow' })
if (!res.ok) {
  console.error(`下载失败：HTTP ${res.status}`)
  process.exit(1)
}

mkdirSync(DEST_DIR, { recursive: true })
writeFileSync(DEST, Buffer.from(await res.arrayBuffer()))
chmodSync(DEST, 0o755)

console.log(`已写入 ${DEST}`)
console.log('用 node scripts/doctor.mjs 确认版本。')
