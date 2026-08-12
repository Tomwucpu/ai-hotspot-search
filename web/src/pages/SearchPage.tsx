import { useCallback, useMemo, useRef, useState } from 'react'
import { useWebSocket } from '../hooks/useWebSocket'
import { ResultCard } from '../components/ResultCard'
import { SummaryPanel } from '../components/SummaryPanel'
import {
  SOURCE_LABEL,
  type SearchResultItem,
  type ServerMessage,
  type SourceStat,
  type Summary,
} from '../types'

type Sort = 'score' | 'time' | 'heat' | 'relevance' | 'importance' | 'credibility'

const SORT_LABEL: Record<Sort, string> = {
  score: '综合分',
  time: '时间',
  heat: '交叉印证',
  relevance: '相关性',
  importance: '重要性',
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

const IMPORTANCE_ORDER = { critical: 4, high: 3, medium: 2, low: 1 }
const CRED_ORDER = { high: 3, medium: 2, low: 1 }

interface Expansion {
  zh: string[]
  en: string[]
  intent: string
  origin: string
}

export function SearchPage({ onMessage }: { onMessage?: (m: ServerMessage) => void }) {
  const [q, setQ] = useState('')
  const [items, setItems] = useState<SearchResultItem[]>([])
  const [partialCount, setPartialCount] = useState<Record<string, number>>({})
  const [stats, setStats] = useState<SourceStat[]>([])
  const [expansion, setExpansion] = useState<Expansion | null>(null)
  const [fetching, setFetching] = useState(false)
  const [analyzing, setAnalyzing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [aiNotice, setAiNotice] = useState<string | null>(null)
  const [overview, setOverview] = useState('')
  const [summary, setSummary] = useState<Summary | null>(null)
  const [summaryReused, setSummaryReused] = useState(false)
  const [sort, setSort] = useState<Sort>('score')
  const [sourceFilter, setSourceFilter] = useState<Set<string>>(new Set())
  /** AI 重排后的新顺序。先不套用，等用户点了才换 —— 见下方 mergeScored 的说明 */
  const [pendingOrder, setPendingOrder] = useState<SearchResultItem[] | null>(null)
  const reqIdRef = useRef<string>('')

  /**
   * AI 评分到达时**只更新字段，不改顺序**。
   *
   * 评分是异步回来的，用户这时候多半正在读第三条。按新分数整页重排，
   * 他正在看的那条会毫无征兆地跳到别处 —— 这是 PLAN 里明确点名要避免的失败模式。
   * 新顺序存起来，由用户自己决定什么时候套用。
   */
  const mergeScored = useCallback((scored: SearchResultItem[]) => {
    setItems((prev) => {
      const byId = new Map(scored.map((s) => [s.id ?? -1, s]))
      const byUrl = new Map(scored.map((s) => [s.url, s]))
      return prev.map((it) => {
        const s = (it.id != null ? byId.get(it.id) : undefined) ?? byUrl.get(it.url)
        // alsoFrom 只有初排消息里有（它来自内存里的去重分组，没有落库），
        // 合并时要保住，否则「也见于」会在 AI 到达后消失
        return s ? { ...it, ...s, alsoFrom: it.alsoFrom } : it
      })
    })
    // 降级时服务端也会推一次（把 pending 改成 skipped），那种情况下顺序没变，
    // 不该弹出重排按钮。只有确实有 AI 评分时才提示。
    if (scored.some((s) => s.aiStatus === 'done')) setPendingOrder(scored)
  }, [])

  const handle = useCallback(
    (m: ServerMessage) => {
      onMessage?.(m)
      // 除了广播类消息，其余只认当前这次查询的推送
      if ('requestId' in m && m.requestId && m.requestId !== reqIdRef.current) return

      switch (m.type) {
        case 'search:expanded':
          setExpansion({ zh: m.zh, en: m.en, intent: m.intent, origin: m.origin })
          break
        case 'search:partial':
          // 每源到达即更新计数，让用户立刻看到「在动」
          setPartialCount((p) => ({ ...p, [m.sourceId]: m.count }))
          break
        case 'search:ranked':
          setItems(m.results)
          setStats(m.stats)
          setFetching(false)
          setAnalyzing(true)
          break
        case 'search:scored':
          mergeScored(m.results)
          break
        case 'search:summary':
          setOverview((s) => s + m.delta)
          break
        case 'search:summary:done':
          setSummary(m.summary)
          setSummaryReused(m.reused)
          break
        case 'ai:status':
          if (!m.available) setAiNotice(m.text ?? m.reason ?? 'AI 不可用')
          break
        case 'search:done':
          setStats(m.stats)
          setFetching(false)
          setAnalyzing(false)
          break
        case 'search:error':
          setError(m.message)
          setFetching(false)
          setAnalyzing(false)
          break
      }
    },
    [onMessage, mergeScored],
  )

  const { state, send } = useWebSocket(handle)

  const search = useCallback(
    (raw?: string) => {
      const query = (raw ?? q).trim()
      if (!query || state !== 'open') return
      if (raw) setQ(raw)
      const requestId = `r${Date.now()}`
      reqIdRef.current = requestId
      setFetching(true)
      setAnalyzing(false)
      setError(null)
      setAiNotice(null)
      setItems([])
      setPartialCount({})
      setStats([])
      setExpansion(null)
      setOverview('')
      setSummary(null)
      setSummaryReused(false)
      setPendingOrder(null)
      send({ type: 'search', requestId, q: query })
    },
    [q, state, send],
  )

  const cancel = () => {
    send({ type: 'cancel', requestId: reqIdRef.current })
    setFetching(false)
    setAnalyzing(false)
  }

  const applyNewOrder = () => {
    if (!pendingOrder) return
    setItems(pendingOrder.map((s) => ({ ...s, alsoFrom: alsoFromOf(items, s) })))
    setPendingOrder(null)
    setSort('score')
  }

  const shown = useMemo(() => {
    let list = items
    if (sourceFilter.size) list = list.filter((i) => sourceFilter.has(i.sourceId))
    // 默认排序保持服务端给的顺序（初排或用户套用过的重排），不在这里二次排序 ——
    // 否则 AI 评分一到达，useMemo 就会自动重排，「不整页跳动」的约定就白写了
    if (sort === 'score') return list

    const sorted = [...list]
    switch (sort) {
      case 'time':
        sorted.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0))
        break
      case 'heat':
        sorted.sort((a, b) => b.crossRefs - a.crossRefs || b.score - a.score)
        break
      case 'relevance':
        sorted.sort((a, b) => b.relevance - a.relevance || b.score - a.score)
        break
      case 'importance':
        sorted.sort(
          (a, b) =>
            (IMPORTANCE_ORDER[b.importance ?? 'low'] ?? 1) -
              (IMPORTANCE_ORDER[a.importance ?? 'low'] ?? 1) || b.score - a.score,
        )
        break
      case 'credibility':
        sorted.sort((a, b) => CRED_ORDER[b.credibility] - CRED_ORDER[a.credibility] || b.score - a.score)
        break
    }
    return sorted
  }, [items, sort, sourceFilter])

  const availableSources = useMemo(() => [...new Set(items.map((i) => i.sourceId))], [items])

  const toggleSource = (id: string) => {
    setSourceFilter((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const busy = fetching || analyzing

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
            onClick={() => search()}
            disabled={state !== 'open' || !q.trim()}
            className="rounded-lg bg-slate-900 px-6 py-2.5 font-medium text-white disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900"
          >
            搜索
          </button>
        )}
      </div>

      {/* 各源实际搜的是扩展词。中文词在 HN 上零命中这类问题，
          不把派发词露出来用户根本无从判断 */}
      {expansion && expansion.origin !== 'fallback' && (
        <p className="mt-2 text-xs text-slate-500">
          检索词扩展（{expansion.intent}）：中文 {expansion.zh.join(' / ')} · 英文{' '}
          {expansion.en.join(' / ')}
          {expansion.origin === 'cache' && <span className="ml-1 text-slate-400">缓存</span>}
        </p>
      )}

      {/* 分阶段进度：源到达即显示，用户不必对着空屏幕干等 */}
      {fetching && (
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

      {/* AI 阶段有自己的指示，但结果已经可以读了 —— 不挡在内容前面 */}
      {analyzing && !aiNotice && (
        <p className="mt-3 animate-pulse text-xs text-slate-400">AI 正在评估与生成摘要…</p>
      )}

      {error && (
        <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      {/* 降级不是错误，用中性色 —— 结果照常可用，只是没有 AI 分量 */}
      {aiNotice && (
        <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
          {aiNotice}
        </div>
      )}

      {stats.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2 text-xs">
          {stats.map((s) => (
            <span
              key={s.sourceId}
              title={[s.query ? `搜索词：${s.query}` : '', s.error].filter(Boolean).join('\n')}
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

      <SummaryPanel
        overview={overview}
        summary={summary}
        streaming={analyzing && !summary}
        reused={summaryReused}
        onQuery={search}
      />

      {items.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
          <div className="flex flex-wrap gap-1">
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

      {/* 重排由用户触发，而不是内容在眼皮底下自己跳走 */}
      {pendingOrder && (
        <button
          onClick={applyNewOrder}
          className="mt-3 w-full rounded-lg border border-dashed border-slate-300 py-2 text-sm text-slate-600 hover:border-slate-500 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:text-slate-100"
        >
          AI 评分已到达，按新的综合分重排 ↑
        </button>
      )}

      <div>
        {shown.map((item, i) => (
          <ResultCard key={item.id ?? item.url} item={item} index={i + 1} />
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

/** 重排时把初排算出的 alsoFrom 带过去 —— 它不在库里，只存在于本次会话 */
function alsoFromOf(prev: SearchResultItem[], s: SearchResultItem): string[] {
  const hit = prev.find((p) => (s.id != null && p.id === s.id) || p.url === s.url)
  return hit?.alsoFrom ?? s.alsoFrom ?? []
}
