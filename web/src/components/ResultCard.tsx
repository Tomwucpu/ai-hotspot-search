import {
  IMPORTANCE_LABEL,
  IMPORTANCE_STYLE,
  SOURCE_COLOR,
  SOURCE_LABEL,
  type SearchResultItem,
} from '../types'

const CRED_STYLE: Record<string, string> = {
  high: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  medium: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  low: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
}
const CRED_LABEL: Record<string, string> = { high: '可信度较高', medium: '可信度一般', low: '可信度存疑' }

function relTime(ts: number | null): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  const h = diff / 3_600_000
  if (h < 1) return `${Math.max(1, Math.round(diff / 60_000))} 分钟前`
  if (h < 24) return `${Math.round(h)} 小时前`
  const d = Math.round(h / 24)
  return d < 30 ? `${d} 天前` : new Date(ts).toLocaleDateString('zh-CN')
}

function metricsText(m: Record<string, number> | null): string {
  if (!m) return ''
  const parts: string[] = []
  if (m.points) parts.push(`${m.points} 分`)
  if (m.likes) parts.push(`${m.likes} 赞`)
  if (m.comments) parts.push(`${m.comments} 评论`)
  if (m.views) parts.push(`${m.views > 9999 ? (m.views / 10000).toFixed(1) + '万' : m.views} 阅读`)
  return parts.join(' · ')
}

export function ResultCard({
  item,
  index,
  highlighted = false,
}: {
  item: SearchResultItem
  index: number
  highlighted?: boolean
}) {
  return (
    <article
      className={`group border-b border-slate-200 px-2 py-4 transition-colors dark:border-slate-800 ${
        highlighted ? 'bg-sky-50/70 dark:bg-sky-950/20' : ''
      }`}
    >
      <div className="flex gap-3">
        <span className="w-6 shrink-0 pt-1 text-right text-sm tabular-nums text-slate-400">
          {index}
        </span>

        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            <span
              className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                SOURCE_COLOR[item.sourceId] ?? 'bg-slate-100 text-slate-700'
              }`}
            >
              {SOURCE_LABEL[item.sourceId] ?? item.sourceId}
            </span>

            {highlighted && (
              <span className="rounded bg-sky-100 px-1.5 py-0.5 text-xs font-medium text-sky-800 dark:bg-sky-950 dark:text-sky-300">
                本次实时
              </span>
            )}

            {item.isNew && (
              <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                新增
              </span>
            )}

            {/* AI 重要性分级。critical 才用实心色块，否则一屏彩色标签等于没分级 */}
            {item.importance && (
              <span
                className={`rounded px-1.5 py-0.5 text-xs font-medium ${IMPORTANCE_STYLE[item.importance]}`}
              >
                {IMPORTANCE_LABEL[item.importance]}
              </span>
            )}

            {/* 交叉印证是可信度里最客观的信号，值得单独强调 */}
            {item.crossRefs > 1 && (
              <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-xs font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
                {item.crossRefs} 源印证
              </span>
            )}

            {item.publishedAt ? (
              <span className="text-xs text-slate-500" title="内容发布时间">
                发布于 {relTime(item.publishedAt)}
              </span>
            ) : item.discoveredAt || item.createdAt ? (
              <span
                className="text-xs text-slate-400"
                title="来源未提供内容发布时间；这里显示搜索源发现或本站收录时间"
              >
                收录于 {relTime(item.discoveredAt ?? item.createdAt)}
              </span>
            ) : null}
            {item.metrics && (
              <span className="text-xs text-slate-500">{metricsText(item.metrics)}</span>
            )}

            {/* AI 评分未到达时展示骨架，而不是让位置空着或稍后整页重排。
                skipped 不显示 —— 那是「本来就没打算评」，不是「还在评」 */}
            {item.aiStatus === 'pending' && (
              <span className="animate-pulse rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-400 dark:bg-slate-800">
                AI 评分中…
              </span>
            )}
            {item.aiStatus === 'done' && (
              <span className="text-xs tabular-nums text-slate-400" title="AI 判定的相关性 0-100">
                相关性 {item.relevance}
              </span>
            )}
          </div>

          <h3 className="mb-1 leading-snug">
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-slate-900 underline-offset-2 hover:underline dark:text-slate-100"
            >
              {item.title}
            </a>
          </h3>

          {item.snippet && (
            <p className="mb-2 line-clamp-2 text-sm text-slate-600 dark:text-slate-400">
              {item.snippet}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {/* 只给结论不给依据的可信度标记会误导用户，所以 reasons 必须展示 */}
            <span className={`rounded px-1.5 py-0.5 ${CRED_STYLE[item.credibility]}`}>
              {CRED_LABEL[item.credibility]}
            </span>
            <span className="text-slate-500">{item.credibilityReasons.join(' · ')}</span>
            {item.alsoFrom.length > 0 && (
              <span className="text-slate-400">
                也见于 {item.alsoFrom.map((s) => SOURCE_LABEL[s] ?? s).join('、')}
              </span>
            )}
          </div>

          {item.tags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {item.tags.map((t) => (
                <span
                  key={t}
                  className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                >
                  {t}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </article>
  )
}
