#!/usr/bin/env node
/**
 * 在**真实字幕语料**上量词典覆盖率（v2.1-M2 §5.1a / §5.1b / §5.3b）。
 *
 * ## 为什么这个脚本也进仓库
 *
 * 和 build-dict.mjs 同一个理由：2026-10-26 的 spike 脚本留在 scratchpad，
 * 一周后被系统回收，M2 开工时只剩文档里的数字、没有能重跑的东西。
 * §5.1b 末尾那句"样本小，往后视频多了可以回来重算（脚本在 scratchpad）"
 * 当时是真的，现在只有这个脚本在仓库里才成立。
 *
 * ## 真实数据的规矩（协作规则 3 / §2.2）
 *
 * 真实 `shadow.db` **只读打开**（`readonly: true`），而且跑完会把
 * sha256 + 字节数 + mtime 和跑之前比一遍，证明一个字节都没动。
 * 这不是客气：M0 那次就是靠"真实库 sha256 全程未变"这条证据才敢说隔离住了。
 *
 * ## 用法
 *
 *   node scripts/dict-coverage.mjs --db resources/dict/dict.db \
 *     [--db2 <另一个 dict.db>] [--label A=只exchange --label2 B=合并lemma] \
 *     [--shadow <shadow.db 路径>] [--report artifacts/dict-coverage.json]
 *
 * ## 查询路径从哪来（M2-2 改）
 *
 * **直接 import `electron/main/services/dict-query.ts` 里真正发货的那份**，
 * 不再在这个脚本里抄一遍。Node 24 原生能剥类型，所以 `.mjs` 能直接 import `.ts`
 * （⚠️ 需要 Node ≥ 22.6；本机是 v24.11.1。更老的 Node 会报
 * "Unknown file extension .ts"，那时候加 `--experimental-strip-types` 或换 tsx）。
 *
 * 为什么非这样不可：这个脚本抄一份查询逻辑的话，它量出来的覆盖率就不是
 * 产品的覆盖率——两边会慢慢漂开，而漂开的表现是"文档里的数字很好看"。
 * 和 M2-1 把脚本哈希记进产物是同一个道理（§5.1c）。
 *
 * 一次跑会同时给**全开**和**关掉缩写展开**两组数，差值就是那一步值多少。
 */
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DICT_STEPS, lookupIn } from '../electron/main/services/dict-query.ts'

const DEFAULT_SHADOW = join(
  homedir(),
  'Library',
  'Application Support',
  'youtube-shadow-reading',
  'shadow.db',
)

function parseArgs(argv) {
  const o = {
    db: null,
    db2: null,
    label: 'A',
    label2: 'B',
    shadow: DEFAULT_SHADOW,
    report: null,
    onlyPunctuated: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--only-punctuated') o.onlyPunctuated = true
    else if (a === '--db') o.db = argv[++i]
    else if (a === '--db2') o.db2 = argv[++i]
    else if (a === '--label') o.label = argv[++i]
    else if (a === '--label2') o.label2 = argv[++i]
    else if (a === '--shadow') o.shadow = argv[++i]
    else if (a === '--report') o.report = argv[++i]
    else throw new Error(`不认识的参数：${a}`)
  }
  if (!o.db) throw new Error('要 --db <dict.db>')
  return o
}

/** 文件的指纹。跑前跑后各取一次，用来证明真实库没被动过 */
function fingerprint(path) {
  const s = statSync(path)
  return {
    字节: s.size,
    mtime: s.mtime.toISOString(),
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
  }
}

// ---------------------------------------------------------------------------
// 语料
// ---------------------------------------------------------------------------

/**
 * 从真实库里取语料：**有补标点版就用它，没有就把 cues 拼起来**。
 *
 * ⚠️ `onlyPunctuated` = 只要那 9 个有标点版的，**为了和 §5.1b 那张四档表对齐**。
 * 2026-11-03 查出来：§5.1a 写的"9 个用标点版文本，2 个用 cues 拼接"
 * 和它自己记的词次对不上——**那 33,643 词次只是 9 个标点版视频的**
 * （本次实测同一子集 33,641 词次，差 2 个词是切词器的细微差别）。
 * 所以 §5.1b 整张表的分母里**没有**那 2 个纯 ASR 视频。
 * 默认取全部 11 个（语料更大更真），比对历史数字时加这个开关。
 */
function readCorpus(shadowPath, onlyPunctuated = false) {
  const db = new Database(shadowPath, { readonly: true })
  try {
    const videos = db.prepare('SELECT id, video_id, title FROM videos ORDER BY id').all()
    const punct = new Map(
      db.prepare('SELECT video_id, text FROM punctuation').all().map((r) => [r.video_id, r.text]),
    )
    const cuesOf = db.prepare('SELECT text FROM cues WHERE video_id = ? ORDER BY idx')

    const docs = []
    for (const v of videos) {
      const p = punct.get(v.video_id)
      if (p && p.trim()) {
        docs.push({ videoId: v.video_id, from: 'punctuation', text: p })
        continue
      }
      if (onlyPunctuated) continue
      const text = cuesOf
        .all(v.id)
        .map((c) => c.text)
        .join(' ')
      if (text.trim()) docs.push({ videoId: v.video_id, from: 'cues', text })
    }
    return docs
  } finally {
    db.close()
  }
}

/**
 * 切词。撇号留在词里（`don't` 是一个词，不是 `don` + `t`），
 * 连字符当分隔（`well-known` → `well` + `known`，因为词典里两种都有）。
 */
function tokenize(text) {
  return text.match(/[A-Za-z]+(?:['’][A-Za-z]+)*/g) ?? []
}

// ---------------------------------------------------------------------------
// 查询路径（§5.3）—— 用的是产品里那份，见文件头
// ---------------------------------------------------------------------------

function makeLookup(dbPath) {
  const db = new Database(resolve(dbPath), { readonly: true })
  const entryStmt = db.prepare('SELECT word, phonetic, translation FROM entries WHERE word = ?')
  // ⚠️ join entries：还原表里有两万多行的原型在本档没有释义（§5.3 / DictTable 的注释）
  const lemmaStmt = db.prepare(
    'SELECT l.word FROM lemma l JOIN entries e ON e.word = l.word WHERE l.form = ?',
  )
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((r) => [r.key, r.value]))

  const table = {
    entry: (w) => entryStmt.get(w) ?? null,
    lemmasOf: (f) => lemmaStmt.all(f).map((r) => r.word),
  }

  /** 命中就返回命中在哪一步，没命中返回 null */
  const lookup = (w, steps = DICT_STEPS) => lookupIn(table, w, steps)?.step ?? null

  return { lookup, meta, close: () => db.close(), entries: Number(meta.entries), lemmaRows: Number(meta.lemmaRows) }
}

// ---------------------------------------------------------------------------
// 量
// ---------------------------------------------------------------------------

const pct = (hit, total) => (total === 0 ? 0 : Number(((hit / total) * 100).toFixed(1)))

function measure(lookupWithSteps, freq, steps_ = DICT_STEPS) {
  const lookup = (w) => lookupWithSteps(w, steps_)
  let formHit = 0
  let tokenTotal = 0
  let tokenHit = 0
  const steps = { exact: 0, case: 0, lemma: 0, abbrev: 0 }
  // 按出现次数分桶，§5.1b 那张表的后三列
  const buckets = { 一次: [0, 0], 两次: [0, 0], '三到五次': [0, 0], 六次以上: [0, 0] }
  const misses = []

  for (const [form, n] of freq) {
    const step = lookup(form)
    tokenTotal += n
    if (step) {
      formHit++
      tokenHit += n
      steps[step]++
    } else if (misses.length < 60) misses.push([form, n])

    const b = n === 1 ? '一次' : n === 2 ? '两次' : n <= 5 ? '三到五次' : '六次以上'
    buckets[b][1]++
    if (step) buckets[b][0]++
  }

  return {
    词形总数: freq.length,
    词形命中率: pct(formHit, freq.length),
    词次总数: tokenTotal,
    词次命中率: pct(tokenHit, tokenTotal),
    低频词命中率_只出现1次: pct(buckets['一次'][0], buckets['一次'][1]),
    低频词样本数_只出现1次: buckets['一次'][1],
    分桶: Object.fromEntries(
      Object.entries(buckets).map(([k, [h, t]]) => [k, `${pct(h, t)}%（${h}/${t}）`]),
    ),
    命中在哪一步: steps,
    没命中的例子: misses.slice(0, 30).map(([w, n]) => `${w}×${n}`),
    // 百分比只留一位小数（和 §5.1b 那张表同一口径），但差值常常不到 0.1 个点，
    // 拿四舍五入后的数相减会得出 0.0 —— 所以把原始计数也带出来
    _原始计数: { 词形命中: formHit, 词形总数: freq.length, 词次命中: tokenHit, 词次总数: tokenTotal },
  }
}

// ---------------------------------------------------------------------------

const opts = parseArgs(process.argv.slice(2))

const before = fingerprint(opts.shadow)
const docs = readCorpus(opts.shadow, opts.onlyPunctuated)
const after = fingerprint(opts.shadow)

const untouched =
  before.sha256 === after.sha256 && before.字节 === after.字节 && before.mtime === after.mtime

const freqMap = new Map()
let tokens = 0
for (const d of docs) {
  for (const t of tokenize(d.text)) {
    tokens++
    freqMap.set(t, (freqMap.get(t) ?? 0) + 1)
  }
}
// 按词形排序，让两次跑的结果逐字节可比
const freq = [...freqMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))

const result = {
  真实库: {
    路径: opts.shadow,
    跑前: before,
    跑后: after,
    一个字节都没动: untouched,
  },
  语料: {
    视频数: docs.length,
    用标点版: docs.filter((d) => d.from === 'punctuation').length,
    用cues拼接: docs.filter((d) => d.from === 'cues').length,
    词次: tokens,
    不同词形: freq.length,
  },
  查询路径: `electron/main/services/dict-query.ts 里真正发货的那份（${DICT_STEPS.join(' → ')}）`,
  只取有标点版的: opts.onlyPunctuated,
}

const a = makeLookup(opts.db)
result[opts.label] = { 库: opts.db, 词条: a.entries, 还原表行数: a.lemmaRows, ...measure(a.lookup, freq) }

/*
  缩写展开值多少：同一个库、同一份语料，只把那一步关掉再量一遍。
  这正是 §5.3b 要的那种阳性对照，只不过这里跑在真实语料上而不是 fixture 上。
*/
const noAbbrev = measure(a.lookup, freq, DICT_STEPS.filter((s) => s !== 'abbrev'))
const full = result[opts.label]._原始计数
const less = noAbbrev._原始计数
const pct2 = (hit, total) => Number(((hit / total) * 100).toFixed(2))
result.缩写展开值多少 = {
  全开: { 词次: pct2(full.词次命中, full.词次总数), 词形: pct2(full.词形命中, full.词形总数) },
  关掉缩写展开: { 词次: pct2(less.词次命中, less.词次总数), 词形: pct2(less.词形命中, less.词形总数) },
  差_词次_个百分点: Number((((full.词次命中 - less.词次命中) / full.词次总数) * 100).toFixed(3)),
  差_词形_个百分点: Number((((full.词形命中 - less.词形命中) / full.词形总数) * 100).toFixed(3)),
  多命中的词次: full.词次命中 - less.词次命中,
  靠这一步命中的词形数: full.词形命中 - less.词形命中,
}
a.close()

if (opts.db2) {
  const b = makeLookup(opts.db2)
  result[opts.label2] = {
    库: opts.db2,
    词条: b.entries,
    还原表行数: b.lemmaRows,
    ...measure(b.lookup, freq),
  }
  b.close()
  result.差距 = {
    词次: Number((result[opts.label2].词次命中率 - result[opts.label].词次命中率).toFixed(1)),
    词形: Number((result[opts.label2].词形命中率 - result[opts.label].词形命中率).toFixed(1)),
    低频词_只出现1次: Number(
      (
        result[opts.label2].低频词命中率_只出现1次 - result[opts.label].低频词命中率_只出现1次
      ).toFixed(1),
    ),
  }
}

if (opts.report) {
  mkdirSync(dirname(resolve(opts.report)), { recursive: true })
  writeFileSync(resolve(opts.report), JSON.stringify(result, null, 2), 'utf8')
}
console.log(JSON.stringify(result, null, 2))

if (!untouched) {
  console.error('\n❌ 真实 shadow.db 的指纹变了！这个脚本只应该只读打开它。')
  process.exit(1)
}
