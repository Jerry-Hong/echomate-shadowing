/**
 * 给 `npm run dev:tmp` 造一份**临时库**的种子数据（v2.1 TDD §3.0，协作规则 3）。
 *
 * 为什么要有它：`npm run dev` 用的是**真实数据目录**，而 v2.1 要做的事里有
 * 「升级清掉旧生词卡」和「清零学习记录」——那是最不该在真实库上练手的两件事。
 * 换成空的临时库又不行：一打开是个空壳，什么都验不了。
 * 所以 dev:tmp = 临时 userData + 这份种子。
 *
 * **数据是现造的，不是真实库的快照**（2026-10-25 Xixi 定）：
 * 快照会把真实内容带进开发流程，一旦被人顺手 `git add` 就进了仓库。
 *
 * ⚠️ 这个脚本**只写它被告知的那个目录**，不认任何默认路径——
 * 少了目录参数就直接退出，不会"猜一个"（猜错的那个就是真实库）。
 *
 * 表结构一律由 `openDb()` 建，这里**不复制一份 schema**：
 * 复制的那一份迟早和真的漂开，而漂开的表现是"dev:tmp 里好好的，真机上崩"。
 * 插入走裸 SQL 而不是 vocab.ts / study.ts 那些服务函数，是故意的——
 * M5 要清的「旧格式卡片」正是**今天这个格式**，而服务函数将来会跟着 v2.1 改。
 * 种子要钉住的是"升级前库里长什么样"，所以只能自己写明。
 */
import { openDb } from '../electron/main/services/db.ts'
import { devUserDataProblem } from './dev-userdata-path.ts'

const DAY_MS = 86_400_000

/** 两个视频：一个人工字幕、一个 ASR 补过标点，正好覆盖界面上那两种徽章 */
const VIDEOS = [
  {
    videoId: 'devseed0001',
    title: '[种子] A Day in My Life as a Developer',
    durationMs: 11 * 60_000 + 24_000,
    captionSource: 'manual',
    hasWordTimings: 0,
    punctuated: 0,
    lines: [
      'Hey everyone, welcome back to my channel.',
      "Today I'm going to walk you through a whole day of work.",
      'I usually start with a quick look at what broke overnight.',
      'And then I attach the debugger and see where it goes.',
    ],
  },
  {
    videoId: 'devseed0002',
    title: '[种子] How I Learned English by Shadowing',
    durationMs: 8 * 60_000 + 2_000,
    captionSource: 'auto',
    hasWordTimings: 1,
    punctuated: 1,
    lines: [
      'So the trick is you seek out the people you actually want to sound like.',
      'I discussed this with my teacher and she said the same thing.',
      'It takes a whole bunch of repetition before it sticks.',
    ],
  },
]

/**
 * 四张**旧格式**（= v2.0 的 `LookupCard`）卡片，M5 要清掉的就是这一种。
 * 刻意把三种 kind 都放一张，外加一张"音标没查到"的——
 * 升级清库那条用例要能证明这几种一视同仁地被清掉。
 */
function oldFormatCards(now: number) {
  return [
    {
      term: 'attach',
      kind: 'word' as const,
      videoId: 'devseed0001',
      context: 'And then I attach the debugger and see where it goes.',
      ipa: '/əˈtætʃ/',
      source: 'dictionaryapi.dev',
      senses: [
        { zh: '连接、挂上（设备、程序）', example: 'Attach the debugger to the process.', exampleZh: '把调试器挂到那个进程上。' },
        { zh: '附上（文件）', example: 'I attached the log to the ticket.', exampleZh: '我把日志附在工单里了。' },
      ],
      expressions: [{ text: 'attach to', register: '日常口语 / 工作', zh: '挂到…上、附到…上' }],
      createdAt: now - 6 * DAY_MS,
    },
    {
      term: 'seek out',
      kind: 'phrase' as const,
      videoId: 'devseed0002',
      context: 'So the trick is you seek out the people you actually want to sound like.',
      ipa: '/siːk aʊt/',
      source: 'wiktionary.org',
      senses: [{ zh: '主动去找、寻觅', example: 'She sought out a mentor on her own.', exampleZh: '她自己去找了一位导师。' }],
      expressions: [{ text: 'seek out vs look for', register: '对比', zh: 'seek out 更强调主动、费力地找' }],
      createdAt: now - 3 * DAY_MS,
    },
    {
      term: 'a whole bunch of',
      kind: 'phrase' as const,
      videoId: 'devseed0002',
      context: 'It takes a whole bunch of repetition before it sticks.',
      ipa: null,
      source: null, // 词典没查到音标：界面要如实显示"无"，不拿模型音标顶替
      senses: [{ zh: '一大堆、好多', example: 'A whole bunch of people showed up.', exampleZh: '来了一大堆人。' }],
      expressions: [],
      createdAt: now - 2 * DAY_MS,
    },
  ]
}

/** 一张旧格式的句子卡片（`sentence` 字段有值，word / phrase 那几张是 null）*/
function oldFormatSentenceCard(now: number) {
  return {
    term: "Today I'm going to walk you through a whole day of work.",
    kind: 'sentence' as const,
    videoId: 'devseed0001',
    context: "Today I'm going to walk you through a whole day of work.",
    createdAt: now - 1 * DAY_MS,
    sentence: {
      translation: '今天我带你过一遍一整天的工作。',
      analysis: '博主在开场交代这一期的内容，语气轻松、像在跟朋友说话。',
      points: [
        { text: 'walk you through', kind: '表达', zh: '带着你一步步过一遍（不是"走过"）' },
        { text: 'a whole day of work', kind: '搭配', zh: '一整天的工作，whole 在这里是口语里的加强' },
      ],
    },
  }
}

function main(): void {
  const target = process.argv[2]
  if (!target) {
    console.error('用法: node scripts/seed-dev-db.ts <userData 目录>')
    console.error('（刻意不给默认值：猜错的那个目录就是你的真实数据库）')
    process.exit(1)
  }
  /*
    那一道目录闸。⚠️ **实现在 `dev-userdata-path.ts`，和 dev:tmp 共用一份**
    （v2.1-M4-0 搬过去的，原来这里自己有一份）。两份的结果是其中一份迟早
    漏一种情形——而漏掉的那一次就是协作规则 3 要防的那一次。
  */
  const problem = devUserDataProblem(target)
  if (problem) {
    console.error(`拒绝执行：${problem}`)
    console.error(`  ${target}`)
    console.error('种子只往临时目录写（协作规则 3）。真要动真实库，请自己动手，不要用这个脚本。')
    process.exit(1)
  }

  const now = Date.now()
  const db = openDb(`${target}/shadow.db`)

  // 幂等：种子视频 / 卡片按固定 video_id 和 term 去重，重复跑不会越种越多
  const seeded = db.prepare("SELECT COUNT(*) AS n FROM videos WHERE video_id LIKE 'devseed%'").get() as { n: number }
  if (seeded.n > 0) {
    console.log('种子已经在了，跳过（要重来请用 npm run dev:tmp -- --reset）')
    db.close()
    return
  }

  const insertVideo = db.prepare(
    `INSERT INTO videos (video_id, url, title, duration_ms, raw_captions, caption_source,
                         has_word_timings, punctuated, segment_sig, created_at, last_opened_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?)`,
  )
  const insertCue = db.prepare(
    'INSERT INTO cues (video_id, idx, text, start_ms, end_ms, words_json) VALUES (?, ?, ?, ?, ?, NULL)',
  )
  const insertUnit = db.prepare(
    'INSERT INTO shadow_units (video_id, idx, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?)',
  )
  const insertVocab = db.prepare(
    `INSERT INTO vocab_items (term, kind, video_id, context, card_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  const insertReview = db.prepare(
    `INSERT INTO review_state (vocab_id, easiness, interval_days, repetitions, lapses, due_at, last_reviewed_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  )
  const insertStudyDay = db.prepare('INSERT INTO study_days (day, ms, updated_at) VALUES (?, ?, ?)')
  const putSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')

  db.transaction(() => {
    // ── 视频 + 字幕 + 跟读单元 ──────────────────────────────────
    const rowIdByVideoId = new Map<string, number>()
    for (const [vi, v] of VIDEOS.entries()) {
      const createdAt = now - (VIDEOS.length - vi) * 5 * DAY_MS
      const info = insertVideo.run(
        v.videoId,
        `https://www.youtube.com/watch?v=${v.videoId}`,
        v.title,
        v.durationMs,
        v.captionSource,
        v.hasWordTimings,
        v.punctuated,
        createdAt,
        now - vi * DAY_MS,
      )
      const rowId = Number(info.lastInsertRowid)
      rowIdByVideoId.set(v.videoId, rowId)
      v.lines.forEach((text, i) => {
        const startMs = 4_000 + i * 6_000
        const endMs = startMs + 5_200
        insertCue.run(rowId, i, text, startMs, endMs)
        insertUnit.run(rowId, i, text, startMs, endMs)
      })
    }

    // ── 旧格式生词卡 + 复习进度 ─────────────────────────────────
    const cards = oldFormatCards(now)
    for (const [ci, c] of cards.entries()) {
      const card = {
        term: c.term,
        kind: c.kind,
        context: c.context,
        videoId: c.videoId,
        pronunciation: { ipa: c.ipa, audioUrl: null, source: c.source },
        senses: c.senses,
        expressions: c.expressions,
        sentence: null,
        ai: { provider: 'openai-compatible', model: 'gpt-4o' },
        createdAt: c.createdAt,
      }
      const info = insertVocab.run(
        c.term,
        c.kind,
        rowIdByVideoId.get(c.videoId) ?? null,
        c.context,
        JSON.stringify(card),
        c.createdAt,
      )
      const vocabId = Number(info.lastInsertRowid)
      // 一张今天到期（复习页才有东西看）、一张早就到期、一张"已掌握"（间隔 > 60 天，
      // M5 的「清除已掌握的」正是拿这条当判据）
      const plan = [
        { interval: 1, reps: 1, due: now - 2 * 60_000, last: now - DAY_MS },
        { interval: 6, reps: 2, due: now - 3 * DAY_MS, last: now - 9 * DAY_MS },
        { interval: 75, reps: 6, due: now + 40 * DAY_MS, last: now - 35 * DAY_MS },
      ][ci % 3]
      insertReview.run(vocabId, 2.5, plan.interval, plan.reps, plan.due, plan.last)
    }

    const s = oldFormatSentenceCard(now)
    const sentenceCard = {
      term: s.term,
      kind: s.kind,
      context: s.context,
      videoId: s.videoId,
      pronunciation: { ipa: null, audioUrl: null, source: null },
      senses: [],
      expressions: [],
      sentence: s.sentence,
      ai: { provider: 'openai-compatible', model: 'gpt-4o' },
      createdAt: s.createdAt,
    }
    const sInfo = insertVocab.run(
      s.term,
      s.kind,
      rowIdByVideoId.get(s.videoId) ?? null,
      s.context,
      JSON.stringify(sentenceCard),
      s.createdAt,
    )
    insertReview.run(Number(sInfo.lastInsertRowid), 2.5, 1, 1, now - 60_000, now - DAY_MS)

    // ── 学习记录：最近 12 天里有 7 天学过，留两个空档 ────────────
    // 空档是故意的：M6 的打卡日历要能把"没学的那天"画成空格子，
    // 连续 N 天全有数据的话，那种格子永远不出现在截图里。
    const minutesByDaysAgo: Record<number, number> = {
      0: 23, 1: 41, 2: 0, 3: 12, 4: 58, 5: 0, 6: 35, 8: 17, 11: 64,
    }
    for (const [daysAgoStr, minutes] of Object.entries(minutesByDaysAgo)) {
      if (minutes === 0) continue
      const d = new Date(now - Number(daysAgoStr) * DAY_MS)
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      insertStudyDay.run(day, minutes * 60_000, now)
    }

    // 今日目标设成 30 分钟：M6 的清零要"清记录但保留目标"，得先有个目标可留
    putSetting.run('study.timer.goalMs', String(30 * 60_000))
  })()

  const counts = {
    videos: (db.prepare('SELECT COUNT(*) AS n FROM videos').get() as { n: number }).n,
    cues: (db.prepare('SELECT COUNT(*) AS n FROM cues').get() as { n: number }).n,
    units: (db.prepare('SELECT COUNT(*) AS n FROM shadow_units').get() as { n: number }).n,
    vocab: (db.prepare('SELECT COUNT(*) AS n FROM vocab_items').get() as { n: number }).n,
    review: (db.prepare('SELECT COUNT(*) AS n FROM review_state').get() as { n: number }).n,
    studyDays: (db.prepare('SELECT COUNT(*) AS n FROM study_days').get() as { n: number }).n,
  }
  db.close()
  console.log('种子已写入:', target)
  console.log(
    `  视频 ${counts.videos} · 字幕 ${counts.cues} · 跟读单元 ${counts.units} · ` +
      `旧格式生词卡 ${counts.vocab}（复习进度 ${counts.review}）· 学习记录 ${counts.studyDays} 天`,
  )
}

main()
