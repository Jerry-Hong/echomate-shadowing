/**
 * 首屏「从这些开始」的推荐视频（v2.2）。
 *
 * 用户的任务从"找材料"就开始了：人工字幕的视频断句才准，而有没有人工字幕
 * 要等加载完才看得出来。这里放的六个都**用 yt-dlp 核实过有名为 `en` 的人工字幕**，
 * 语速按字幕算（词数 / 时长）。换视频之前先核实这两件事，不要凭印象填。
 *
 * 只是一张静态清单：不联网、不落库。缩略图地址由界面按 id 拼
 * （`i.ytimg.com`，CSP 的 img-src 早就放行了它）。
 */
export interface StarterVideo {
  videoId: string
  title: string
  /** 时长，取整到分钟。只用来显示「N 分钟」 */
  minutes: number
}

export interface StarterGroup {
  id: 'easy' | 'medium' | 'hard'
  label: string
  /** 组名旁边那句说明。**按核实过的事实写**（时长、语速），不写没验证过的特征 */
  note: string
  videos: StarterVideo[]
}

export const STARTER_GROUPS: StarterGroup[] = [
  {
    id: 'easy',
    label: '入门',
    note: '短，语速慢',
    videos: [
      {
        videoId: 'H14bBuluwB8',
        // Angela Lee Duckworth
        title: 'Grit: The Power of Passion and Perseverance',
        minutes: 6,
      },
      {
        videoId: '8S0FDjFBj8o',
        // Will Stephen
        title: 'How to sound smart in your TEDx Talk',
        minutes: 5,
      },
    ],
  },
  {
    id: 'medium',
    label: '进阶',
    note: '日常语速，15 到 20 分钟的演讲',
    videos: [
      {
        videoId: 'RcGyVTAoXEU',
        // Kelly McGonigal
        title: 'How to Make Stress Your Friend',
        minutes: 14,
      },
      {
        videoId: 'iCvmsMzlF7o',
        // Brené Brown
        title: 'The Power of Vulnerability',
        minutes: 20,
      },
    ],
  },
  {
    id: 'hard',
    label: '挑战',
    note: '语速快',
    videos: [
      {
        videoId: 'arj7oStGLkU',
        // Tim Urban
        title: 'Inside the Mind of a Master Procrastinator',
        minutes: 14,
      },
      {
        videoId: 'eIho2S0ZahI',
        // Julian Treasure
        title: 'How to Speak So That People Want to Listen',
        minutes: 9,
      },
    ],
  },
]

export const starterUrl = (videoId: string): string => `https://www.youtube.com/watch?v=${videoId}`

export const starterThumbnail = (videoId: string): string =>
  `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
