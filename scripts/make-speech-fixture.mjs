#!/usr/bin/env node
/**
 * 生成 e2e:dev 用的**真实语音**替身：`tests/fixtures/speech-16k.wav`（v2-M4 第 1 步）。
 *
 *   node scripts/make-speech-fixture.mjs
 *
 * ## 为什么需要它
 *
 * `tests/dev/vad.spec.ts` 里一直写着一句话：唯一的测试缝 `window.__vadTestStream`
 * 需要一段**真实语音**的 MediaStream，而"仓库里没有这样的素材"。于是
 * "VAD 认不认得出人声、`onSpeechEnd` 到底带回了什么音频"这一整段只能靠人对着
 * 麦克风说话——而 M4 的录音功能恰恰全长在那段音频上。
 *
 * Chromium 的 `--use-file-for-fake-audio-capture` 在 Electron 下不生效
 *（见 src/vad/engine.ts 的实测结论：帧照常流动，内容恒为静音），
 * 所以素材只能自己造。
 *
 * ## 为什么用 macOS 自带的 `say` + `afconvert`
 *
 *   · **真语音**。合成音也是人声波形，Silero 判得出来；换成正弦波或白噪声
 *     就只是在验"模型会不会把噪声当人声"，和跟读毫无关系。
 *   · **离线、零依赖、可复现**。不下载任何素材、不引第三方库、不碰网络
 *     （《协作规则》规则 2）。
 *   · 直接产出 **16kHz 单声道**，正是 vad-web 喂给模型的采样率，
 *     测试里 decodeAudioData 不用重采样。
 *
 * 产物约 54KB、1.7 秒，**入库**（见 tests/fixtures/）：几十 KB 换来一层
 * 自动验证，比"每次改录音都得人工对着麦克风念一遍"便宜太多。
 * 这个脚本留着是为了说清它的来历、以及哪天要换一句话时能原样再生成一次。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = resolve(import.meta.dirname, '..')
const OUT = join(ROOT, 'tests', 'fixtures', 'speech-16k.wav')

/**
 * 念什么。
 *
 * 刻意是**一句连贯的英文**、中间没有长停顿：这一句要被当成"用户跟读了一句话"，
 * 中间如果有超过 redemptionMs(400ms) 的空隙，模型会判成两段语音，
 * 于是"一句一段"的用例会莫名其妙地收到两次 onSpeechEnd。
 * 需要多段的用例自己把这一句播两遍（见 tests/dev/fixtures.ts 的 __speak）。
 */
const TEXT = 'This is a test of shadow reading.'
/** 固定发音人，否则产物跟着机器的默认语音变，字节数断言会在别的机器上红 */
const VOICE = 'Samantha'

function run(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: 'pipe' })
  } catch (e) {
    throw new Error(`${cmd} 失败：${e.stderr?.toString() || e.message}`)
  }
}

const tmp = join(tmpdir(), `shadow-speech-${process.pid}.aiff`)
try {
  mkdirSync(dirname(OUT), { recursive: true })
  run('say', ['-v', VOICE, '-o', tmp, TEXT])
  // LEI16@16000 / 单声道 = vad-web 喂给 Silero 的那一档
  run('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', tmp, OUT])
  console.log(`已生成 ${OUT}`)
  console.log(`  发音人 ${VOICE}｜内容「${TEXT}」`)
} finally {
  rmSync(tmp, { force: true })
}
