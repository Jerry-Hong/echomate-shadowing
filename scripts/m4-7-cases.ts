/**
 * M4-7 模型对比的 8 个用例（TDD §7.4a 二）。**纯数据，没有逻辑。**
 *
 * ## 这些上下文是编的，要先给 Xixi 审
 *
 * 词条取自 `docs/lookup-style-samples.md`（college 除外：样例里没有单义简单词，借 M2-5 的听音用例）。
 * 样例是 ChatGPT 对话，**没有视频上下文**，所以【视频】标题、【原句】、【前后】各 2 句
 * 都是 Claude 照"这个词最可能出现在什么 YouTube 视频里"写的。
 * `--dry-run` 会把它们全部打印出来；**Xixi 审过（可改）才真调**。改这里不用动别的文件。
 *
 * ⚠️ 写的时候守的几条：
 *   - 前后句**不直接解释词条**，免得模型照抄上下文就算"用上了【前后】"；
 *   - 用例 2（acute）的前后句刻意不出现 chronic / severe，那两个词只在收藏词里——
 *     要看的是模型会不会**自己从收藏词里**连过去，而不是从字幕里抄；
 *   - 用例 3（credential）是搜索框查的：**三样都不带**，看「在这个视频里」那一节会不会硬写；
 *   - 「关于我」是一段**中性样例**，不是 Xixi 真实的那段，也不照抄样例文档里针对他个人背景的句子。
 */
import type { LookupKind } from '../shared/types.ts'

export interface CaseSpec {
  /** 1~8，和 TDD §7.4a 那张表的编号一致 */
  id: number
  /** 发给模型的词条（产品里是折叠之后的原型；这 8 个都已经是原型） */
  term: string
  kind: LookupKind
  /** 'search' = 搜索框查的：不带视频标题 / 原句 / 前后句 */
  source: 'video' | 'search'
  videoTitle?: string
  /** 原句。句子类产品不发（【词条】本身就是原句），这里照产品的样子填成句子本身 */
  context?: string
  neighbors?: { before: string[]; after: string[] }
  /** 机检用的长度区间（非空行数），含两端 */
  lengthRange: readonly [number, number]
  /** 这一条主要看什么（照抄 §7.4a 的表，人读时对照） */
  focus: string
}

/** 常见词 / 多义词 / 句子：60~120 行（M4-2 骨架） */
const NORMAL: readonly [number, number] = [60, 120]

export const CASES: readonly CaseSpec[] = [
  {
    id: 1,
    term: 'special',
    kind: 'word',
    source: 'video',
    videoTitle: 'What I Eat in a Week on a Budget | Easy Weeknight Meals',
    context: 'They had a lunch special going on, so I grabbed the chicken bowl for like eight bucks.',
    neighbors: {
      before: [
        "So on Wednesday I honestly didn't feel like cooking at all.",
        "There's this little Mexican place right around the corner from my office.",
      ],
      after: [
        'It was way more food than I expected for the price.',
        'I saved half of it for dinner, which felt like a win.',
      ],
    },
    lengthRange: NORMAL,
    focus: '义项回扣核心感觉；收藏词里有 discount，看会不会自然连到 specials（特价）',
  },
  {
    id: 2,
    term: 'acute',
    kind: 'word',
    source: 'video',
    videoTitle: "What Happens to Your Body When You Don't Sleep | A Doctor Explains",
    context: 'Acute sleep loss, even just one bad night, can make you more sensitive to pain the next day.',
    neighbors: {
      before: [
        "Let's start with the short-term effects, because these show up fast.",
        "A lot of people think one all-nighter doesn't really count.",
      ],
      after: [
        'The good news is that most of this bounces back once you catch up on sleep.',
        "But if it keeps happening night after night, that's a different conversation.",
      ],
    },
    lengthRange: NORMAL,
    focus: '收藏词里有 chronic、severe，看会不会做「acute ≠ severe」',
  },
  {
    id: 3,
    term: 'credential',
    kind: 'word',
    source: 'search',
    lengthRange: NORMAL,
    focus: '搜索框查的（不带视频 / 原句 / 前后）：「在这个视频里」**整节不写**；收藏词里有 qualification',
  },
  {
    id: 4,
    term: 'college',
    kind: 'word',
    source: 'video',
    videoTitle: 'Day in My Life as an ER Nurse | 12-Hour Night Shift',
    context: "I actually didn't go to college right after high school, I worked at a coffee shop for two years first.",
    neighbors: {
      before: ['A lot of you have been asking how I got into nursing.', "So here's the short version."],
      after: [
        'Then I started taking night classes, mostly just to see if I liked it.',
        "And that's pretty much where I figured out what I wanted to do.",
      ],
    },
    /*
      v2.1-M4-7 terra 重跑后 Xixi 定（选 A）：**删掉简单档**，college 和别的词一样 60~120 行。
      经过：15~25（5 个模型写了 28~66）→ 20~35（terra 仍写 57，没把它归进简单档）→ 删掉。
      Xixi 读第二轮 pair 时 terra 的 college 是 66 行，评价是"长度合适"。
    */
    lengthRange: NORMAL,
    focus: '不硬凑义项（terra 重跑时把「high school」当成了 college 的一个义项）',
  },
  {
    id: 5,
    term: 'domain knowledge',
    kind: 'phrase',
    source: 'video',
    videoTitle: "How I'd Learn Data Analysis If I Had to Start Over",
    context: 'The tools are the easy part. What really sets you apart is domain knowledge.',
    neighbors: {
      before: [
        'Everyone obsesses over which programming language to learn first.',
        "But here's what nobody really tells you.",
      ],
      after: [
        'If you understand how a hospital or a retail business actually runs, your analysis just gets better.',
        "So pick an industry you're curious about and go deep.",
      ],
    },
    lengthRange: NORMAL,
    focus: '逐词美式音标 + 注明「AI 生成」；整个词组不给音标',
  },
  {
    id: 6,
    term: 'with a whole baggage of',
    kind: 'phrase',
    source: 'video',
    videoTitle: 'Why I Moved Back Home at 27',
    context: 'Moving back home came with a whole baggage of expectations from my family.',
    neighbors: {
      before: ['I thought going back would make everything easier.', 'And in some ways, it did.'],
      after: [
        'Suddenly everyone had an opinion about what I should do next.',
        'It took me a while to figure out what I actually wanted.',
      ],
    },
    lengthRange: NORMAL,
    focus: '原话不标准：要有「这个说法不太自然，更常见的是 X」的提醒，不说成「你听错了」',
  },
  {
    id: 7,
    term: "you can't add a free soda to a carry out order",
    kind: 'sentence',
    source: 'video',
    videoTitle: "I Tried Every Fast Food App Deal So You Don't Have To",
    context: "you can't add a free soda to a carry out order",
    neighbors: {
      before: [
        'So the app says you get a free soda with any combo this week.',
        'I tried to order it for pickup, and it just would not let me.',
      ],
      after: ['You have to actually eat inside to get it.', 'Which kind of defeats the whole point for me.'],
    },
    lengthRange: NORMAL,
    focus: '用上【前后】（app 优惠、要堂食才有）；收藏词里有 takeout',
  },
  {
    id: 8,
    term: 'It also only lets you use it on 6 premade recipes that didn\'t allow any changes.',
    kind: 'sentence',
    source: 'video',
    videoTitle: 'I Tested 5 Smart Kitchen Gadgets — Are They Worth It?',
    context: "It also only lets you use it on 6 premade recipes that didn't allow any changes.",
    neighbors: {
      before: [
        'The air fryer has this smart cooking mode that sounds amazing on paper.',
        "But there's a catch.",
      ],
      after: [
        'So if you like to tweak things, this is going to drive you nuts.',
        "For eighty dollars more than the basic model, I just don't think it's worth it.",
      ],
    },
    lengthRange: NORMAL,
    focus: '逐段拆解；收藏词里有 customize',
  },
]

/**
 * 「关于我」的中性样例（不是 Xixi 真实的那段）。
 * 机检"有没有原样复述「关于我」"拿它做比对（连续 12 个字以上重合就标）。
 */
export const ABOUT_ME_SAMPLE =
  '我在一家公司做产品运营，平时主要靠看美国的 YouTube 视频练听力和口语，喜欢做饭和旅行。' +
  '英语中级，阅读还行，但听力和地道的口语表达比较弱，希望例句贴近日常生活和工作。'

/**
 * 最近收藏的 20 个词（最新的在前，形状同产品 `recentVocabTerms` 的返回值）。
 *
 * 刻意放了 6 个能自然联系的，和无关的穿插着排（位置不提示哪个有关）：
 *   discount ↔ special（specials 特价）· chronic / severe ↔ acute ·
 *   qualification ↔ credential · takeout ↔ carry out（用例 7）· customize ↔ 不许改的食谱（用例 8）
 * 其余 14 个是无关词，用来看会不会**硬凑**。无关词刻意避开了 8 个用例的标题和前后句里出现过的词
 * （例如不放 figure out / catch up），免得"字幕里正好有"被误读成"从收藏词里连过去"。
 * 传给 `buildExplainUser` 之前照产品的口径排除当前词（`excludeCurrent`，比较走 `lookupKey`）。
 */
export const RECENT_VOCAB: readonly string[] = [
  'discount',
  'commute',
  'chronic',
  'reluctant',
  'run into',
  'severe',
  'overwhelmed',
  'qualification',
  'procrastinate',
  'takeout',
  'deadline',
  'awkward',
  'customize',
  'sustainable',
  'in the long run',
  'rely on',
  'hang out',
  'compromise',
  'itinerary',
  'resilient',
]
