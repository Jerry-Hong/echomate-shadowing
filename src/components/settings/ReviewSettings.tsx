import { useEffect, useState } from 'react'
import { DEFAULT_REVIEW_CONFIG, PACE_LABEL } from '@shared/review'
import type { ReviewPace } from '@shared/types'
import { useVocabStore } from '../../store/vocab'

/**
 * 复习节奏。
 *
 * 「按记忆曲线」是默认也是推荐值——SM-2 的间隔本来就是照着遗忘曲线算的。
 * 另外两档不改曲线本身，只是把下次到期整体拉近或推远
 * （见 shared/review.ts 的 PACE_FACTOR）。
 */
export function ReviewSettings() {
  const config = useVocabStore((s) => s.config)
  const setConfig = useVocabStore((s) => s.setConfig)
  const load = useVocabStore((s) => s.load)
  const [busy, setBusy] = useState(false)

  // 设置页可能先于任何一个复习页被打开，这时 store 里还是默认值
  useEffect(() => {
    void load()
  }, [load])

  const update = async (patch: Partial<typeof config>) => {
    setBusy(true)
    try {
      await setConfig({ ...config, ...patch })
    } finally {
      setBusy(false)
    }
  }

  const PACES: ReviewPace[] = ['intensive', 'auto', 'relaxed']

  return (
    <section className="settings-group" data-testid="review-settings" data-pace={config.pace}>
      <h3>复习</h3>

      <label>
        节奏
        <span className="row" data-testid="pace-options">
          {PACES.map((p) => (
            <button
              key={p}
              type="button"
              className={`badge toggle ${config.pace === p ? 'on' : ''}`}
              data-testid={`pace-${p}`}
              data-selected={config.pace === p}
              disabled={busy}
              onClick={() => void update({ pace: p })}
            >
              {PACE_LABEL[p]}
            </button>
          ))}
        </span>
      </label>
      <p className="muted hint">
        「按记忆曲线」就是 SM-2 原样的间隔；「加强」把下次复习提前一半，「轻松」推后。
        曲线本身不变，随时可以换回来。
      </p>

      <label>
        每天最多复习
        <input
          type="number"
          min={0}
          max={500}
          data-testid="daily-limit-input"
          value={config.dailyLimit}
          disabled={busy}
          onChange={(e) => void update({ dailyLimit: Number(e.target.value) || 0 })}
        />
      </label>
      <p className="muted hint">
        0 表示不限。积压了两百条时一次全推出来，多半的结果是直接关掉页面——
        默认 {DEFAULT_REVIEW_CONFIG.dailyLimit} 条。
      </p>
    </section>
  )
}
