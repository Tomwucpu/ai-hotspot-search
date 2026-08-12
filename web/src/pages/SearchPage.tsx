import { useCallback, useMemo, useRef, useState } from 'react'
import { useWebSocket } from '../hooks/useWebSocket'
import { ResultCard } from '../components/ResultCard'
import { SOURCE_LABEL, type SearchResultItem, type ServerMessage, type SourceStat } from '../types'

type Sort = 'score' | 'time' | 'heat' | 'credibility'

const SORT_LABEL: Record<Sort, string> = {
  score: '综合分',
  time: '时间',
  heat: '交叉印证',
  credibility: '可信度',
}

const STATUS_TEXT: Record<string, string> = {
  ok: '正常',
  cached: '缓存',
  stale: '过期缓存',
  rate_limited: '配额已满',
  circuit_open: '熔断中',
  timeout: '超时',
  error: '失败',
}

export function SearchPage({
  onMessage,
}: {
  onMessage?: (m: ServerMessage) => void
}) {
  const [q, setQ] = useState('')
  const [items, setItems] = useState<SearchResultItem[]>([])
  const [partialCount, setPartialCount] = useState<Record<string, number>>({})
  const [stats, setStats] = useState<SourceStat[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sort, setSort] = useState<Sort>('score')
  const [sourceFilter, setSourceFilter] = useState<Set<string>>(new Set())
  const reqIdRef = useRef<string>('')

  const handle = useCallback(
    (m: ServerMessage) => {
      onMessage?.(m)
      switch (m.type) {
        case 'search:partial':
          if (m.requestId !== reqIdRef.current) return
          // 每源到达即更新计数，让用户立刻看到「在动」
          setPartialCount((p) => ({ ...p, [m.sourceId]: m.count }))
          break
        case 'search:ranked':
          if (m.requestId !== reqIdRef.current) return
          setItems(m.results)
          break
        case 'search:done':
          if (m.requestId !== reqIdRef.current) return
          setStats(m.stats)
          setBusy(false)
          break
        case 'search:error':
          if (m.requestId !== reqIdRef.current) return
          setError(m.message)
          setBusy(false)
          break
      }
    },
    [onMessage],
  )

  const { state, send } = useWebSocket(handle)

  const search = () => {
    const query = q.trim()
    if (!query || state !== 'open') return
    const requestId = `r${Date.now()}`
    reqIdRef.current = requestId
    setBusy(true)
    setError(null)
    setItems([])
    setPartialCount({})
    setStats([])
    send({ type: 'search', requestId, q: query })
  }

  const cancel = () => {
    send({ type: 'cancel', requestId: reqIdRef.current })
    setBusy(false)
  }

  const shown = useMemo(() => {
    let list = items
    if (sourceFilter.size) list = list.filter((i) => sourceFilter.has(i.sourceId))
    const sorted = [...list]
    switch (sort) {
      case 'time':
        sorted.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0))
        break
      case 'heat':
        sorted.sort((a, b) => b.crossRefs - a.crossRefs || b.score - a.score)
        break
      case 'credibility': {
        const w = { high: 3, medium: 2, low: 1 }
        sorted.sort((a, b) => w[b.credibility] - w[a.credibility] || b.score - a.score)
        break
      }
      default:
        sorted.sort((a, b) => b.score - a.score)
    }
    return sorted
  }, [items, sort, sourceFilter])

  const availableSources = useMemo(
    () => [...new Set(items.map((i) => i.sourceId))],
    [items],
  )

  const toggleSource = (id: string) => {
    setSourceFilter((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <div className="flex gap-2">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && search()}
          placeholder="输入关键词，从 HN / 掘金 / Bing / arXiv 聚合查找热点"
          className="flex-1 rounded-lg border border-slate-300 bg-white px-4 py-2.5 outline-none focus:border-slate-500 dark:border-slate-700 dark:bg-slate-900"
        />
        {busy ? (
          <button
            onClick={cancel}
            className="rounded-lg bg-slate-200 px-5 py-2.5 font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            取消
          </button>
        ) : (
          <button
            onClick={search}
            disabled={state !== 'open' || !q.trim()}
            className="rounded-lg bg-slate-900 px-6 py-2.5 font-medium text-white disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900"
          >
            搜索
          </button>
        )}
      </div>

      {/* 分阶段进度：源到达即显示，用户不必对着空屏幕干等 */}
      {busy && (
        <div className="mt-3 flex flex-wrap gap-2 text-xs text-slate-500">
          {Object.entries(partialCount).map(([s, n]) => (
            <span key={s} className="rounded bg-slate-100 px-2 py-1 dark:bg-slate-800">
              {SOURCE_LABEL[s] ?? s} ✓ {n} 条
            </span>
          ))}
          <span className="animate-pulse rounded bg-slate-100 px-2 py-1 dark:bg-slate-800">
            抓取中…
          </span>
        </div>
      )}

      {error && (
        <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      {stats.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2 text-xs">
          {stats.map((s) => (
            <span
              key={s.sourceId}
              title={s.error}
              className={`rounded px-2 py-1 ${
                s.status === 'ok' || s.status === 'cached'
                  ? 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                  : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
              }`}
            >
              {SOURCE_LABEL[s.sourceId] ?? s.sourceId} {STATUS_TEXT[s.status] ?? s.status} · {s.count}{' '}
              条 · {s.ms}ms
            </span>
          ))}
        </div>
      )}

      {items.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
          <div className="flex gap-1">
            {(Object.keys(SORT_LABEL) as Sort[]).map((s) => (
              <button
                key={s}
                onClick={() => setSort(s)}
                className={`rounded px-2.5 py-1 text-sm ${
                  sort === s
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                }`}
              >
                {SORT_LABEL[s]}
              </button>
            ))}
          </div>

          <div className="ml-auto flex gap-1">
            {availableSources.map((s) => (
              <button
                key={s}
                onClick={() => toggleSource(s)}
                className={`rounded px-2 py-1 text-xs ${
                  sourceFilter.size === 0 || sourceFilter.has(s)
                    ? 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-200'
                    : 'text-slate-400'
                }`}
              >
                {SOURCE_LABEL[s] ?? s}
              </button>
            ))}
          </div>
        </div>
      )}

      <div>
        {shown.map((item, i) => (
          <ResultCard key={item.url} item={item} index={i + 1} />
        ))}
      </div>

      {!busy && items.length === 0 && !error && (
        <p className="mt-16 text-center text-sm text-slate-400">
          输入关键词开始查询。结果按综合分排序，可信度仅供参考、不是事实核查。
        </p>
      )}
    </div>
  )
}
