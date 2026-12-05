import { ipcMain } from 'electron'
import type { VideoSummary } from '@shared/types'
import type { Db } from '../services/db'
import { listVideos, removeVideos } from '../services/videos'

/**
 * 视频库的 IPC（v2-M2 §4A.3）。业务逻辑都在 services/videos.ts 里，这里只接线。
 *
 * ⚠️ **v2 第一次新增 IPC channel**（v1 一条都没加）。两条都是新增，
 * `captions:fetch` / `shadow:*` 一个字没动——它们身上压着一整组 E2E。
 *
 * 为什么不挂到 `captions:fetch` 的返回值上（v1 那套"给已有返回值加字段"的做法）：
 * 列表要在**没有任何视频被加载**时就能显示（app 一启动就要），
 * 而 `captions:fetch` 只有在用户贴了链接之后才会被调用。
 */
export function registerVideosIpc(getDb: () => Db | null, userDataDir: string): void {
  /**
   * 数据库还没起来时给**空列表**而不是抛错：侧栏宁可空着，也不该让播放页白屏。
   * 和 `shadow:getConfig` 给默认值是同一个理由。
   */
  ipcMain.handle('videos:list', (): VideoSummary[] => {
    const db = getDb()
    return db ? listVideos(db) : []
  })

  /**
   * 返回**真正删掉的数量**，不是入参的长度。
   * 界面要据此说"删了 N 个"——回显入参长度的话，一个已经不在库里的 id
   * 也会被报成删成功，而用户那条"怎么还在列表里"的疑问没有任何线索。
   */
  ipcMain.handle('videos:remove', (_e, videoIds: string[]): number => {
    const db = getDb()
    if (!db) return 0
    // 渲染进程传过来的东西一律当不可信：IPC 入参不是函数调用，
    // 这里收到一个非数组就会让 for...of 抛进 ipcMain、在渲染侧变成一个
    // 没人接的 rejected promise——界面上表现为"点了删除什么都没发生"
    if (!Array.isArray(videoIds)) return 0
    /**
     * `userDataDir` 是录音文件的根（v2-M4 §6.4，第 7 步）：删视频要连带删
     * 这个视频的录音。为什么连文件一起交给 `removeVideos` 而不是在这儿
     * 分两步调——见那个函数的注释（"删一个视频只有一个入口"）。
     */
    return removeVideos(db, userDataDir, videoIds.filter((id) => typeof id === 'string'))
  })
}
