#!/usr/bin/env node
/**
 * 从 ECDICT 原始数据构建只读词典库 `dict.db`（v2.1-M2 §5.1b / §5.2）。
 *
 * ## 为什么这个脚本必须在仓库里
 *
 * 2026-10-26 的 spike 脚本留在 scratchpad，**一周之后就被系统回收了**——
 * 原始数据和脚本一起没了，M2 开工时等于从零再来一遍。TDD §5.1b 里
 * "脚本在 scratchpad，重跑一次几十秒"那句话当时是真的，现在不成立了。
 * 所以构建管道进仓库，原始数据**仍然只进 scratchpad**（见下）。
 *
 * ## 原始数据的规矩（§5.1）
 *
 * `ecdict.csv`（66.01 MB）和 `lemma.en.txt`（2.32 MB）**只下到一个独立空目录、
 * 设成只读、不进仓库、不进包**。进仓库的只有这个脚本和它的产物 `dict.db`（6.65 MB）。
 * 下载钉在一个 commit 上而不是 `master`——理由和 M1 锁 tag 一样：
 * `master` 随时会动，钉住才让这个脚本可复现。
 *
 * ## 用法
 *
 *   node scripts/build-dict.mjs --raw <原始数据目录> --out resources/dict/dict.db
 *
 * 可选：
 *   --tier 1|2|3|4   档位，默认 2（常用词+，§5.1b 定的那档）
 *   --with-lemma     还原表里**合并** lemma.en.txt（默认只用 ECDICT 自己的 exchange）
 *   --report <file>  把对账数字写成 JSON（给 TDD 回填用）
 *
 * 每次建库会在产物旁边写一份 `dict.meta.json`（和库里 `meta` 表逐字一致），
 * 里面记着**这个脚本自己的内容哈希**。为什么要记见下面 scriptSha256 的注释。
 *
 * ⚠️ 原始数据是外部下载的内容，当**不可信输入**处理：目录由参数传进来，
 * 脚本自己不去那个目录里找别的东西、不在那儿执行任何代码。
 */
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const out = { tier: 2, withLemma: false, report: null, raw: null, out: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--raw') out.raw = argv[++i]
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--tier') out.tier = Number(argv[++i])
    else if (a === '--with-lemma') out.withLemma = true
    else if (a === '--report') out.report = argv[++i]
    else throw new Error(`不认识的参数：${a}`)
  }
  if (!out.raw) throw new Error('要 --raw <原始数据目录>（ecdict.csv + lemma.en.txt 所在处）')
  if (!out.out) throw new Error('要 --out <dict.db 的路径>')
  if (![1, 2, 3, 4].includes(out.tier)) throw new Error(`--tier 只能是 1~4，给的是 ${out.tier}`)
  return out
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * 按行解析 ECDICT 的 csv。
 *
 * ⚠️ **按行拆是有前提的**：字段里不能有真正的换行。这个前提是实测过的——
 * `wc -l ecdict.csv` = 770,612 = 表头 + 770,611 条，和 README 说的条数一致，
 * 说明释义里那些 `\n` 是**字面的反斜杠 n**，不是换行符。
 * 但前提不能只靠一次实测，所以下面 parseLine 遇到引号没闭合会**当场报错**，
 * 而不是悄悄把半行当成一条记录——那样的表现是"少了几千个词条而没人知道"。
 */
export function parseLine(line, lineNo) {
  const cells = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else inQuotes = false
      } else cur += c
    } else if (c === '"') inQuotes = true
    else if (c === ',') {
      cells.push(cur)
      cur = ''
    } else cur += c
  }
  if (inQuotes) {
    throw new Error(
      `第 ${lineNo} 行的引号没闭合。说明字段里有真正的换行，` +
        `按行解析这条路不成立了，得换成流式 CSV 解析器。行首：${line.slice(0, 60)}`,
    )
  }
  cells.push(cur)
  return cells
}

export const COLUMNS = [
  'word',
  'phonetic',
  'definition',
  'translation',
  'pos',
  'collins',
  'oxford',
  'tag',
  'bnc',
  'frq',
  'exchange',
  'detail',
  'audio',
]

function readEcdict(csvPath) {
  const text = readFileSync(csvPath, 'utf8')
  /*
    ⚠️ **这份 csv 是 CRLF 的。** 不剥掉 `\r` 的话，每行最后一个字段
    （`audio`）尾巴上挂一个回车，而表头比对会以"两串看起来一模一样的列名不相等"
    收场——第一次跑就是这么报的，预期和实际打出来一个字不差。
    所以报错里要把差异**可见化**（JSON.stringify），不然下次还得猜。
  */
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))

  const header = parseLine(lines[0], 1)
  // 列顺序变了就必须当场停：错位之后"音标"列里装的是释义，而这事一眼看不出来
  if (header.join(',') !== COLUMNS.join(',')) {
    throw new Error(
      `ecdict.csv 的列和预期不一样。\n预期：${JSON.stringify(COLUMNS)}\n实际：${JSON.stringify(header)}`,
    )
  }

  const rows = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const cells = parseLine(line, i + 1)
    if (cells.length !== COLUMNS.length) {
      throw new Error(`第 ${i + 1} 行有 ${cells.length} 列，预期 ${COLUMNS.length} 列`)
    }
    const r = {}
    for (let c = 0; c < COLUMNS.length; c++) r[COLUMNS[c]] = cells[c]
    rows.push(r)
  }
  return rows
}

// ---------------------------------------------------------------------------
// 档位筛选（§5.1b 的四档）
// ---------------------------------------------------------------------------

const rank = (s) => {
  const n = Number(s)
  // 0 = 没有排名。ECDICT 的 bnc / frq 只排到 5 万，全库 92.6% 两个字段都是 0
  return Number.isFinite(n) && n > 0 ? n : Infinity
}

/** ① 常用词：有考试标签 或 bnc/frq 排名 ≤5 万 或 ≤2 字母 */
export function isCommon(r) {
  if (r.tag.trim()) return true
  if (rank(r.bnc) <= 50_000 || rank(r.frq) <= 50_000) return true
  return r.word.length <= 2
}

/**
 * ② 常用词+ 额外收的两类（§5.1b 第二件事）。
 *
 * 为什么是"留词条"而不是"靠规则展开"：ECDICT **本来就收了** `I'm`/`it's`/`don't`
 * （释义就写着"it is的缩写"），它们只是既没考试标签也没词频排名，
 * 被 ① 的筛法滤掉了。实测把它们留下来，"不含缩写展开"那一列从 94.7% 跳到 98.8% 词次——
 * 只多 0.14 MB。规则展开（`gonna`/`wanna`）仍然要做，但那是锦上添花。
 */
export function isPlusExtra(r) {
  const w = r.word
  if (/\s/.test(w)) return false
  // 带撇号的单词形词条：I'm、don't、it's
  if (/['’]/.test(w)) return true
  /*
    全大写缩略词：API、HTTP、LLM。

    ⚠️ **纯字母，不放数字和点。** 第一版写成 `/^[A-Z][A-Z0-9.]*$/`，
    额外收进 347 个带点的缩略词（`A.D.` / `A.B.C.` / `A.F.C.` 这类），
    其中 285 个不在 ① 里 —— 于是 ② 变成 61,204 条，而 §5.1b 那张四档对比表
    用的是 60,919 条。多收的那些本身不算错（`A.D.`、`P.M.` 是真缩写），
    但**那就不是 Xixi 批的那一档了**，整张对比表都得重算。
    要收它们是另一个决定，不在 M2 里顺手做。
  */
  return /^[A-Z]{2,}$/.test(w)
}

export function selectTier(rows, tier) {
  if (tier === 4) return rows
  // ③ 中间档：全量去掉多词条目
  if (tier === 3) return rows.filter((r) => !/\s/.test(r.word))
  if (tier === 1) return rows.filter(isCommon)
  return rows.filter((r) => isCommon(r) || isPlusExtra(r))
}

// ---------------------------------------------------------------------------
// 词形还原表
// ---------------------------------------------------------------------------

/**
 * ECDICT 的 `exchange` 字段。格式是 `键:值` 用 `/` 隔开，例如
 * `go` → `d:gone/p:went/i:going/3:goes`，`a-coming` → `0:a-come/1:i`。
 *
 * 两个方向：
 *   · `0:X`   这条词是 X 的变形  → (form = 本词, lemma = X)
 *   · 其它键   值是本词的变形      → (form = 值,  lemma = 本词)
 *
 * ⚠️ **`1:` 必须跳过。它不是词形，是标记位**（p 过去式 / s 复数 / r 比较级 /
 * i 现在分词 / d 过去分词 / 3 第三人称单数）。§5.1a 第四节踩过：
 * `a-coming` 的 `0:a-come/1:i` 被当成词形，造出了 `i → a-coming`，
 * 语料里 1,097 次 `i` 被"还原"到一个不存在的词上，覆盖率虚高到 97.8%。
 * 这个坑是靠肉眼看数字发现的，所以 §5.3b 要求有用例钉住
 * **还原表里不许有单字母 form**。
 */
export function pairsFromExchange(rows) {
  const pairs = []
  for (const r of rows) {
    const ex = r.exchange.trim()
    if (!ex) continue

    /*
      先把整条 exchange 拆成键值表，因为 `0:` 方向的**变形类型**
      藏在 `1:` 那个标记位里（v2.1-M2-4 加的 kind 列要用它）。
      §5.1a 踩过的那个"标记位不是词形"的坑，这里正是它的正经用途。
    */
    const parts = new Map()
    for (const part of ex.split('/')) {
      const i = part.indexOf(':')
      if (i >= 0) parts.set(part.slice(0, i), part.slice(i + 1).trim())
    }

    for (const [key, val] of parts) {
      if (!val) continue
      if (key === '1') continue // ← 标记位，不是词形
      // 0: 本词是别人的变形，类型在 1: 里；其它键本身就是类型
      if (key === '0') pairs.push([r.word, val, parts.get('1') ?? ''])
      else pairs.push([val, r.word, key])
    }
  }
  return pairs
}

/**
 * 「它也可能是某个词的变形」那一块的噪音过滤（v2.1-M2-4，TDD §5.3e）。
 *
 * ## 这些行是给谁用的
 *
 * 还原表有两个用途：
 *   (a) **词形还原**：`went` 本身不是词条 → 查到 `go`。这时 form **不在** entries 里。
 *   (b) **「也可能是…」**：`saw` 本身是词条（锯子），同时又是 `see` 的过去式。
 *       这时 form **在** entries 里，而原样命中已经发生了，这一行只为第二块服务。
 *
 * 所以**只有 (b) 那类行才可能被滤掉**——滤掉 (a) 会真的少查到词。
 * 判断方式就是 `entries.has(form)`。
 *
 * ## 两条规则（2026-11-04 Xixi 定，从实测的 6,471 对里量出来的）
 *
 * 1. **原型释义没有新信息**（一边的释义被另一边包含）：121 对。
 *    `rumbling`/`rumble` 同为"隆隆声"、`bicycles→bicycle`、`accountants→accountant`。
 * 2. **词形是全大写缩略词**：46 对，**全部是假阳性**。
 *    `AIDS→aid`、`BIOS→bio`、`UPS→up`、`PS→p`、`DNS→dn`——缩略词不可能是变形。
 *
 * ⚠️ **刻意不采用的第三条**：「词形自己的释义里已经点明原型就跳过」。
 * 它能滤掉 2,427 对，但实测会把 **saw / left / found / rose / lay / fell /
 * wound / bore 全部滤掉**——而那恰恰是最该显示的一批。
 * 它们之所以命中这条规则，正是因为 ECDICT 点明了关系（`saw` 的末行就是
 * "see的过去式"）；而卡片要补的是**原型自己的释义**（see 是什么意思），
 * 词典那句话没给。重复一点点不误导，滤掉就真的少了东西。
 */
export function isNoisyAlso(form, lemma, entries) {
  const a = entries.get(form)
  // form 不在本档里 → 这是 (a) 类的词形还原行，一律保留
  if (a === undefined) return true === false
  // 规则 2：全大写缩略词不可能是变形
  if (/^[A-Z]{2,}$/.test(form)) return true
  // 规则 1：原型的释义没带来新信息
  const norm = (s) => String(s).replace(/\\n/g, ' ').replace(/\s+/g, '').replace(/[，,。.；;（）()]/g, '')
  const b = entries.get(lemma)
  if (b === undefined) return false
  const x = norm(a)
  const y = norm(b)
  return x.includes(y) || y.includes(x)
}

/**
 * `lemma.en.txt`：`lemma/词频 -> 变形1,变形2,…`，`;` 开头是注释。
 *
 * ⚠️ **这份数据的授权和 ECDICT 不一样**，见文件头：
 * "This lemma list is provided 'as is' and is free to use for any research
 * and/or educational purposes." —— 这不是 MIT，是窄得多的一条。
 * 所以默认**不合并**它，只在 `--with-lemma` 下用来做对比测量（TDD §5.1）。
 */
export function pairsFromLemma(path) {
  const pairs = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith(';')) continue
    const arrow = t.indexOf('->')
    if (arrow < 0) continue
    const lemma = t.slice(0, arrow).trim().split('/')[0].trim()
    if (!lemma) continue
    for (const form of t.slice(arrow + 2).split(',')) {
      const f = form.trim()
      if (f) pairs.push([f, lemma, ''])
    }
  }
  return pairs
}

// ---------------------------------------------------------------------------
// 脚本自己的指纹
// ---------------------------------------------------------------------------

/**
 * 这个脚本文件的内容哈希，建库时写进 `meta.scriptSha256`。
 *
 * ## 为什么需要它
 *
 * **脚本和产物会漂开，而漂开的那一刻什么都不报。** 2026-11-03 的破坏验证里
 * 真实发生过：破坏 ③ 重建过库，之后脚本还原了、产物没重建，于是跑破坏 ⑤/⑥ 时
 * "体积在预算内"跟着红——那是残留，不是它们造成的，排查花掉的时间全在这儿。
 * 反过来更糟：**脚本改对了、库还是旧的，所有纯函数用例照常绿**，
 * 因为它们验的是脚本，不是库。筛法改了忘了重建，表现是"库里少几千个词
 * 而没人知道"——和 §5.1b 那个 `1:` 标记位的 bug 是同一类。
 *
 * 所以把哈希记进产物：下面那条用例一比，**改了脚本没重建就报红**。
 *
 * 口径是**原始字节**，注释改一个字也算。这是故意的：
 * 分不清"注释改动"和"筛法改动"的唯一安全做法，就是都当成要重建。
 * 代价是改注释得重跑一次建库（几十秒），比漏掉一次真改动便宜得多。
 *
 * 档位和 `--with-lemma` 这两个构建参数本来就在 `meta.tier` / `meta.withLemmaEn`
 * 里、也已经有断言钉着，所以这里只补缺的那一半：脚本本身。
 */
export function scriptSha256() {
  return sha256(fileURLToPath(import.meta.url))
}

// ---------------------------------------------------------------------------
// 建库
// ---------------------------------------------------------------------------

export function build(opts) {
  const rawDir = resolve(opts.raw)
  const csvPath = join(rawDir, 'ecdict.csv')
  const lemmaPath = join(rawDir, 'lemma.en.txt')

  const t0 = Date.now()
  const all = readEcdict(csvPath)
  const tRead = Date.now() - t0

  const picked = selectTier(all, opts.tier)

  const exPairs = pairsFromExchange(all)
  const lemmaPairs = opts.withLemma ? pairsFromLemma(lemmaPath) : []

  /*
    去重按 (form, lemma) 这一对，而不是只按 form：一个词形可以有多个原型
    （`saw` → see / saw），查询时要把每个候选都试一遍。只按 form 留一条
    会无声地丢掉另一个原型，表现是"某些词查不到而且看不出为什么"。
  */
  // 词条表先建好，噪音过滤要按释义比对（见 isNoisyAlso）
  const entryMap = new Map(picked.map((r) => [r.word, r.translation]))

  const seen = new Set()
  const pairs = []
  let noisy = 0
  for (const [form, lemma, kind] of [...exPairs, ...lemmaPairs]) {
    // 原型和词形一样的行没有意义（查原样那一步已经试过了）
    if (form === lemma) continue
    const k = `${form}\u0000${lemma}`
    if (seen.has(k)) continue
    seen.add(k)
    // 「也可能是…」那一块的噪音，建库时就滤掉（不在查询时滤：产物更小、
    // 查询不做字符串活、而且滤掉了什么记在产物里可以对账）
    if (isNoisyAlso(form, lemma, entryMap)) {
      noisy++
      continue
    }
    pairs.push([form, lemma, kind ?? ''])
  }

  const outPath = resolve(opts.out)
  mkdirSync(dirname(outPath), { recursive: true })
  // 重建而不是增量写：留着旧库会让"筛法改了但库没更新"这种事静默发生
  for (const suffix of ['', '-wal', '-shm']) rmSync(outPath + suffix, { force: true })

  const db = new Database(outPath)
  /*
    WITHOUT ROWID + word 当主键：主键索引就是数据本体，不另存一份。
    §5.1a 量过，这个选择下 ② 档是 6.34 MiB / 6.65 MB。
  */
  db.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE entries (
      word        TEXT PRIMARY KEY,
      phonetic    TEXT NOT NULL,
      translation TEXT NOT NULL
    ) WITHOUT ROWID;
    -- ⚠️ 不要再给 form 建索引（注意：这段在模板字符串里，不能用反引号）。
    -- WITHOUT ROWID 表的主键 (form, word) 本身就是一棵以 form 开头的 B-tree，
    -- 按 form 查已经走得到它。第一版多建了一个 idx_lemma_form，
    -- dbstat 量出来它 1.39 MB，和 lemma 表本体一个大小 ——
    -- 等于把整张表白存了两遍，占到成品的两成。
    -- kind = 变形类型（v2.1-M2-4）：p 过去式 / d 过去分词 / i 现在分词 /
    -- 3 第三人称单数 / s 复数 / r 比较级 / t 最高级，以及 dp / pd / s3 / 3s 这类组合键。
    -- 它让卡片能说出"saw 也可能是 see 的**过去式**"而不只是"saw 和 see 有关"。
    -- 空字符串 = 这一对没有类型信息（lemma.en.txt 来的那些；默认不合并它）。
    CREATE TABLE lemma (
      form  TEXT NOT NULL,
      word  TEXT NOT NULL,
      kind  TEXT NOT NULL,
      PRIMARY KEY (form, word)
    ) WITHOUT ROWID;
    CREATE TABLE meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
  `)

  const insEntry = db.prepare('INSERT OR IGNORE INTO entries (word, phonetic, translation) VALUES (?, ?, ?)')
  const insLemma = db.prepare('INSERT OR IGNORE INTO lemma (form, word, kind) VALUES (?, ?, ?)')
  const insMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')

  db.transaction(() => {
    for (const r of picked) insEntry.run(r.word, r.phonetic, r.translation)
    for (const [form, lemma, kind] of pairs) insLemma.run(form, lemma, kind)
  })()

  const entryCount = db.prepare('SELECT count(*) n FROM entries').get().n
  const lemmaCount = db.prepare('SELECT count(*) n FROM lemma').get().n
  // 还原到一个库里没有的词 = 这一行走不通。不删它（换档位就有用了），但要报出来
  const danglingLemma = db
    .prepare('SELECT count(*) n FROM lemma WHERE word NOT IN (SELECT word FROM entries)')
    .get().n

  const meta = {
    source: 'https://github.com/skywind3000/ECDICT',
    sourceCommit: '39cfb9672c0906b63569e0453c2e6abfb9ab182a',
    license: 'MIT (ECDICT 本体)',
    tier: String(opts.tier),
    withLemmaEn: String(opts.withLemma),
    entries: String(entryCount),
    lemmaRows: String(lemmaCount),
    builtAt: new Date().toISOString(),
    ecdictSha256: sha256(csvPath),
    // 建这个库的脚本长什么样。对不上就说明库是旧的 —— 见 scriptSha256 的注释
    scriptSha256: scriptSha256(),
  }
  if (opts.withLemma) meta.lemmaEnSha256 = sha256(lemmaPath)
  db.transaction(() => {
    for (const [k, v] of Object.entries(meta)) insMeta.run(k, v)
  })()

  db.exec('VACUUM')
  db.close()

  /*
    同一份 meta 再写一份 JSON 放在产物旁边。

    为什么要这份冗余的文件：`dict.db` 是 5.5 MB 二进制，**在 git diff 里
    是一团看不见的东西**——提交时没人能从 diff 看出这次库到底重建了没有。
    有了这个文件，"脚本改了且库重建了"在同一个 commit 的 diff 里
    就是 scriptSha256 和 builtAt 两行变化，肉眼可见。

    它和库里 meta 表**逐字一致**，由下面那条用例互相钉住：
    手改 JSON 骗过脚本哈希比对的那条路也被这条互检堵掉了。

    路径跟着 --out 走，所以往 scratchpad 建对比库不会污染仓库。
  */
  const metaJsonPath = outPath.replace(/\.db$/, '') + '.meta.json'
  writeFileSync(metaJsonPath, JSON.stringify(meta, null, 2) + '\n', 'utf8')

  const bytes = statSync(outPath).size
  const report = {
    档位: opts.tier,
    合并lemma_en: opts.withLemma,
    原始词条: all.length,
    入库词条: entryCount,
    还原表行数: lemmaCount,
    其中原型不在本档: danglingLemma,
    exchange给的对数: exPairs.length,
    滤掉的噪音对: noisy,
    lemma_en给的对数: lemmaPairs.length,
    字节: bytes,
    MB: Number((bytes / 1e6).toFixed(2)),
    MiB: Number((bytes / 1048576).toFixed(2)),
    读csv毫秒: tRead,
    总毫秒: Date.now() - t0,
    产物: outPath,
    元数据: metaJsonPath,
  }

  if (opts.report) {
    mkdirSync(dirname(resolve(opts.report)), { recursive: true })
    writeFileSync(resolve(opts.report), JSON.stringify(report, null, 2), 'utf8')
  }
  return report
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/*
  ⚠️ **只有被当命令行跑时才执行。**

  不加这道判断的话，单测一 `import` 这个文件它就自己开始建库——
  缺参数直接抛，整个测试文件连一条断言都跑不到。
  而 §5.3b 要求的几条阳性对照（`1:` 标记位被跳过、档位筛法）
  恰恰只能靠导入这些纯函数来验。
*/
const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (invokedDirectly) {
  const report = build(parseArgs(process.argv.slice(2)))
  for (const [k, v] of Object.entries(report)) console.log(`  ${k.padEnd(18)} ${v}`)
}
