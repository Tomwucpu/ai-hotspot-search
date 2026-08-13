import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { useWebSocket, type ConnState } from '../hooks/useWebSocket'
import { ResultCard } from '../components/ResultCard'
import { SummaryPanel } from '../components/SummaryPanel'
import { ActivityIcon, ExternalLinkIcon, LoaderIcon, SearchIcon } from '../components/Icons'
import {
  SOURCE_LABEL,
  type Credibility,
  type Importance,
  type PartialSearchResult,
  type ResultFilters,
  type ResultSort,
  type SearchResultItem,
  type ServerMessage,
  type SourceStat,
  type Summary,
  type TrendingItem,
} from '../types'

const SORT_LABEL: Record<ResultSort, string> = {
  score: '综合分',
  time: '发布时间',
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

const IMPORTANCE_ORDER: Record<Importance, number> = { critical: 4, high: 3, medium: 2, low: 1 }
const CRED_ORDER: Record<Credibility, number> = { high: 3, medium: 2, low: 1 }
const ALL_SOURCES = ['hackernews', 'juejin', 'bing', 'arxiv', 'bilibili', '36kr']
const PAGE_SIZE = 20

interface Expansion {
  zh: string[]
  en: string[]
  intent: string
  origin: string
}

interface FiltersState {
  sources: Set<string>
  importance: Set<Importance>
  credibility: Set<Credibility>
  languages: Set<'zh' | 'en'>
  timeRange: 'all' | 'day' | 'week' | 'month'
  isNewOnly: boolean
  tagsText: string
}

const EMPTY_FILTERS: FiltersState = {
  sources: new Set(),
  importance: new Set(),
  credibility: new Set(),
  languages: new Set(),
  timeRange: 'all',
  isNewOnly: false,
  tagsText: '',
}

export function SearchPage({
  onMessage,
  onConnectionState,
}: {
  onMessage?: (m: ServerMessage) => void
  onConnectionState?: (state: ConnState) => void
}) {
  const [q, setQ] = useState('')
  const [activeQ, setActiveQ] = useState('')
  const [liveItems, setLiveItems] = useState<SearchResultItem[]>([])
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
  const [sort, setSort] = useState<ResultSort>('score')
  const [filters, setFilters] = useState<FiltersState>(EMPTY_FILTERS)
  /** AI 重排后的新顺序。先不套用，等用户点了才换。 */
  const [pendingOrder, setPendingOrder] = useState<SearchResultItem[] | null>(null)
  const reqIdRef = useRef<string>('')

  const apiFilters = useMemo<ResultFilters>(() => {
    const now = Date.now()
    const from =
      filters.timeRange === 'day'
        ? now - 24 * 60 * 60_000
        : filters.timeRange === 'week'
          ? now - 7 * 24 * 60 * 60_000
          : filters.timeRange === 'month'
            ? now - 30 * 24 * 60 * 60_000
            : undefined
    return {
      sources: [...filters.sources],
      importance: [...filters.importance],
      credibility: [...filters.credibility],
      languages: [...filters.languages],
      tags: parseTags(filters.tagsText),
      from,
      isNew: filters.isNewOnly ? true : undefined,
    }
  }, [filters])

  const localQuery = useInfiniteQuery({
    queryKey: ['local-results', activeQ, sort, serializableFilters(apiFilters)],
    queryFn: ({ pageParam }) =>
      api.results({
        q: activeQ,
        sort,
        filters: apiFilters,
        cursor: pageParam,
        limit: PAGE_SIZE,
        dedupe: true,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!activeQ,
    staleTime: 0,
  })

  const trendingQuery = useQuery({
    queryKey: ['trending'],
    queryFn: api.trending,
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  })

  /**
   * AI 评分到达时只更新字段，不改顺序。新顺序存起来，由用户自己决定何时套用，
   * 避免阅读中的内容毫无征兆地跳走。
   */
  const mergeScored = useCallback((scored: SearchResultItem[]) => {
    setLiveItems((prev) => {
      const byId = new Map(scored.map((s) => [s.id ?? -1, s]))
      const byUrl = new Map(scored.map((s) => [s.url, s]))
      return prev.map((it) => {
        const s = (it.id != null ? byId.get(it.id) : undefined) ?? byUrl.get(it.url)
        return s ? { ...it, ...s, alsoFrom: it.alsoFrom } : it
      })
    })
    if (scored.some((s) => s.aiStatus === 'done')) setPendingOrder(scored)
  }, [])

  const handle = useCallback(
    (m: ServerMessage) => {
      onMessage?.(m)
      if ('requestId' in m && m.requestId && m.requestId !== reqIdRef.current) return

      switch (m.type) {
        case 'search:expanded':
          setExpansion({ zh: m.zh, en: m.en, intent: m.intent, origin: m.origin })
          break
        case 'search:partial':
          setPartialCount((p) => ({ ...p, [m.sourceId]: m.count }))
          setLiveItems((prev) => mergePartialResults(prev, m.results))
          break
        case 'search:ranked':
          setLiveItems(m.results)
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
    [mergeScored, onMessage],
  )

  const { state, send } = useWebSocket(handle)

  useEffect(() => onConnectionState?.(state), [onConnectionState, state])

  const search = useCallback(
    (raw?: string) => {
      const query = (raw ?? q).trim()
      if (!query) return
      if (raw) setQ(raw)

      const requestId = `r${Date.now()}`
      reqIdRef.current = requestId
      setActiveQ(query) // 先触发本地 FTS；WS 是否在线不影响历史结果秒出
      setFetching(state === 'open')
      setAnalyzing(false)
      setError(state === 'open' ? null : '实时连接尚未就绪，已先展示站内历史结果。')
      setAiNotice(null)
      setLiveItems([])
      setPartialCount({})
      setStats([])
      setExpansion(null)
      setOverview('')
      setSummary(null)
      setSummaryReused(false)
      setPendingOrder(null)
      if (state === 'open') send({ type: 'search', requestId, q: query })
    },
    [q, send, state],
  )

  const cancel = () => {
    send({ type: 'cancel', requestId: reqIdRef.current })
    setFetching(false)
    setAnalyzing(false)
  }

  const applyNewOrder = () => {
    if (!pendingOrder) return
    setLiveItems(pendingOrder.map((s) => ({ ...s, alsoFrom: alsoFromOf(liveItems, s) })))
    setPendingOrder(null)
    setSort('score')
  }

  const filteredLive = useMemo(
    () => sortItems(liveItems.filter((item) => matchesFilters(item, apiFilters)), sort),
    [apiFilters, liveItems, sort],
  )
  const historical = useMemo(
    () => localQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [localQuery.data],
  )
  const historicalWithoutLive = useMemo(() => {
    const liveKeys = new Set(filteredLive.map(resultKey))
    return historical.filter((item) => !liveKeys.has(resultKey(item)))
  }, [filteredLive, historical])
  const shown = useMemo(
    () => [...filteredLive, ...historicalWithoutLive],
    [filteredLive, historicalWithoutLive],
  )

  const busy = fetching || analyzing
  const hasFilters = activeFilterCount(filters) > 0

  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <div className="flex gap-2">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && search()}
          placeholder="输入关键词：先检索站内历史，同时抓取最新热点"
          className="flex-1 rounded-lg border border-slate-300 bg-white px-4 py-2.5 outline-none focus:border-slate-500 dark:border-slate-700 dark:bg-slate-900"
        />
        {busy ? (
          <button
            onClick={cancel}
            className="rounded-lg bg-slate-200 px-5 py-2.5 font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            取消实时抓取
          </button>
        ) : (
          <button
            onClick={() => search()}
            disabled={!q.trim()}
            className="rounded-lg bg-slate-900 px-6 py-2.5 font-medium text-white disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900"
          >
            搜索
          </button>
        )}
      </div>

      {activeQ && (
        <p className="mt-2 text-xs text-slate-500">
          站内历史结果零成本检索
          {state === 'open' ? ' · 实时抓取同步进行' : ' · 实时连接恢复后可再次搜索更新'}
        </p>
      )}

      {expansion && expansion.origin !== 'fallback' && (
        <p className="mt-2 text-xs text-slate-500">
          检索词扩展（{expansion.intent}）：中文 {expansion.zh.join(' / ')} · 英文{' '}
          {expansion.en.join(' / ')}
          {expansion.origin === 'cache' && <span className="ml-1 text-slate-400">缓存</span>}
        </p>
      )}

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

      {analyzing && !aiNotice && (
        <p className="mt-3 animate-pulse text-xs text-slate-400">AI 正在评估与生成摘要…</p>
      )}

      {error && (
        <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
          {error}
        </div>
      )}

      {localQuery.error && (
        <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          站内检索失败：{errorText(localQuery.error)}
        </div>
      )}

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
              条{s.filteredCount ? `（过滤 ${s.filteredCount} 条噪声）` : ''} · {s.ms}ms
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

      {activeQ && (
        <div className="mt-5 grid gap-5 md:grid-cols-[12rem_minmax(0,1fr)]">
          <aside className="md:sticky md:top-20 md:self-start">
            <FilterPanel
              filters={filters}
              onChange={setFilters}
              onClear={() => setFilters(EMPTY_FILTERS)}
            />
          </aside>

          <main className="min-w-0">
            <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
              <label className="text-sm text-slate-500" htmlFor="result-sort">
                排序
              </label>
              <select
                id="result-sort"
                value={sort}
                onChange={(e) => setSort(e.target.value as ResultSort)}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900"
              >
                {(Object.keys(SORT_LABEL) as ResultSort[]).map((s) => (
                  <option key={s} value={s}>
                    {SORT_LABEL[s]}
                  </option>
                ))}
              </select>

              <span className="text-xs text-slate-400">
                {filteredLive.length > 0 && `本次实时 ${filteredLive.length} 条 · `}
                已加载历史 {historicalWithoutLive.length} 条
              </span>

              {hasFilters && (
                <button
                  onClick={() => setFilters(EMPTY_FILTERS)}
                  className="ml-auto text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
                >
                  清除 {activeFilterCount(filters)} 个筛选
                </button>
              )}
            </div>

            {pendingOrder && (
              <button
                onClick={applyNewOrder}
                className="mt-3 w-full rounded-lg border border-dashed border-slate-300 py-2 text-sm text-slate-600 hover:border-slate-500 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:text-slate-100"
              >
                AI 评分已到达，按新的综合分重排本次实时结果 ↑
              </button>
            )}

            <div aria-live="polite">
              {shown.map((item, i) => (
                <ResultCard
                  key={`${item.id ?? item.url}-${resultKey(item)}`}
                  item={item}
                  index={i + 1}
                  highlighted={i < filteredLive.length}
                />
              ))}
            </div>

            {localQuery.isLoading && shown.length === 0 && (
              <p className="py-12 text-center text-sm text-slate-400">正在检索站内历史…</p>
            )}

            {!localQuery.isLoading && shown.length === 0 && !localQuery.error && (
              <p className="py-12 text-center text-sm text-slate-400">
                {hasFilters ? '当前筛选条件下没有结果。' : '站内暂无命中，实时结果到达后会显示在这里。'}
              </p>
            )}

            <LoadMore
              hasMore={!!localQuery.hasNextPage}
              loading={localQuery.isFetchingNextPage}
              onLoad={() => void localQuery.fetchNextPage()}
            />
          </main>
        </div>
      )}

      {!activeQ && (
        <TrendingPanel
          items={trendingQuery.data ?? []}
          loading={trendingQuery.isLoading}
          error={trendingQuery.isError}
          onQuery={search}
          onRetry={() => void trendingQuery.refetch()}
        />
      )}
    </div>
  )
}

function TrendingPanel({
  items,
  loading,
  error,
  onQuery,
  onRetry,
}: {
  items: TrendingItem[]
  loading: boolean
  error: boolean
  onQuery: (query: string) => void
  onRetry: () => void
}) {
  return (
    <section className="mt-10 overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-xl shadow-slate-950/5 dark:border-white/10 dark:bg-slate-900/70">
      <div className="flex flex-col gap-4 border-b border-slate-200/80 bg-slate-950 px-5 py-6 text-white sm:flex-row sm:items-end sm:justify-between sm:px-7 dark:border-white/10">
        <div>
          <p className="text-[0.68rem] font-bold tracking-[0.2em] text-rose-300 uppercase">Weibo realtime</p>
          <h2 className="mt-2 flex items-center gap-2 text-2xl font-semibold tracking-tight"><ActivityIcon size={22} />微博热搜榜</h2>
          <p className="mt-2 text-sm text-slate-300">点击话题直接查询多源历史与最新内容；榜单缓存 10 分钟。</p>
        </div>
        <p className="text-xs text-slate-400">可信度仅供参考，热度不等于事实重要性</p>
      </div>

      {loading ? (
        <div className="grid gap-px bg-slate-200/80 sm:grid-cols-2 dark:bg-white/10">
          {Array.from({ length: 10 }, (_, index) => <span key={index} className="m4-skeleton h-16" />)}
        </div>
      ) : error ? (
        <div className="grid min-h-48 place-items-center px-5 py-10 text-center">
          <div><p className="text-sm font-semibold text-slate-800 dark:text-slate-200">热榜暂时不可用</p><p className="mt-1 text-xs text-slate-500 dark:text-slate-400">其它搜索功能不受影响。</p><button type="button" onClick={onRetry} className="m4-secondary-button mt-4"><LoaderIcon size={16} />重试</button></div>
        </div>
      ) : items.length === 0 ? (
        <div className="grid min-h-48 place-items-center px-5 py-10 text-center text-sm text-slate-500 dark:text-slate-400">当前没有可展示的热搜数据。</div>
      ) : (
        <ol className="grid gap-px bg-slate-200/80 sm:grid-cols-2 dark:bg-white/10">
          {items.slice(0, 12).map((item, index) => (
            <li key={`${item.sourceId}-${item.url}`} className="group flex min-w-0 items-center gap-3 bg-white px-4 py-3 transition hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800/80">
              <span className={`grid size-8 shrink-0 place-items-center rounded-lg text-sm font-bold tabular-nums ${index < 3 ? 'bg-rose-500 text-white' : 'bg-slate-100 text-slate-500 dark:bg-white/5 dark:text-slate-400'}`}>{index + 1}</span>
              <button type="button" onClick={() => onQuery(item.title)} className="min-h-11 min-w-0 flex-1 cursor-pointer py-1 text-left">
                <span className="block truncate text-sm font-semibold text-slate-900 group-hover:text-indigo-600 dark:text-white dark:group-hover:text-indigo-300">{item.title}</span>
                <span className="mt-0.5 flex items-center gap-2 text-xs text-slate-400"><SearchIcon size={13} />{formatHeat(item.metrics?.views)} 热度</span>
              </button>
              <a href={item.url} target="_blank" rel="noopener noreferrer" className="m4-icon-button h-9 min-h-9 w-9 min-w-9" aria-label={`在微博打开 ${item.title}`} title="打开微博话题"><ExternalLinkIcon size={15} /></a>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

function formatHeat(value: number | undefined): string {
  if (!value) return '—'
  return new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

function FilterPanel({
  filters,
  onChange,
  onClear,
}: {
  filters: FiltersState
  onChange: (next: FiltersState) => void
  onClear: () => void
}) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900/50">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-medium">筛选</h2>
        {activeFilterCount(filters) > 0 && (
          <button onClick={onClear} className="text-xs text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">
            清除
          </button>
        )}
      </div>

      <FilterGroup title="来源">
        {ALL_SOURCES.map((source) => (
          <Check
            key={source}
            label={SOURCE_LABEL[source] ?? source}
            checked={filters.sources.has(source)}
            onChange={() => onChange({ ...filters, sources: toggled(filters.sources, source) })}
          />
        ))}
      </FilterGroup>

      <FilterGroup title="发布时间">
        <select
          value={filters.timeRange}
          onChange={(e) => onChange({ ...filters, timeRange: e.target.value as FiltersState['timeRange'] })}
          className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
        >
          <option value="all">不限</option>
          <option value="day">24 小时内</option>
          <option value="week">7 天内</option>
          <option value="month">30 天内</option>
        </select>
      </FilterGroup>

      <FilterGroup title="重要性">
        {(['critical', 'high', 'medium', 'low'] as Importance[]).map((value) => (
          <Check
            key={value}
            label={{ critical: '重大', high: '重要', medium: '一般', low: '次要' }[value]}
            checked={filters.importance.has(value)}
            onChange={() => onChange({ ...filters, importance: toggled(filters.importance, value) })}
          />
        ))}
      </FilterGroup>

      <FilterGroup title="可信度">
        {(['high', 'medium', 'low'] as Credibility[]).map((value) => (
          <Check
            key={value}
            label={{ high: '较高', medium: '一般', low: '存疑' }[value]}
            checked={filters.credibility.has(value)}
            onChange={() => onChange({ ...filters, credibility: toggled(filters.credibility, value) })}
          />
        ))}
      </FilterGroup>

      <FilterGroup title="语言">
        <Check
          label="中文"
          checked={filters.languages.has('zh')}
          onChange={() => onChange({ ...filters, languages: toggled(filters.languages, 'zh') })}
        />
        <Check
          label="英文"
          checked={filters.languages.has('en')}
          onChange={() => onChange({ ...filters, languages: toggled(filters.languages, 'en') })}
        />
      </FilterGroup>

      <FilterGroup title="标签">
        <input
          value={filters.tagsText}
          onChange={(e) => onChange({ ...filters, tagsText: e.target.value })}
          placeholder="多个标签用逗号分隔"
          className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs outline-none focus:border-slate-500 dark:border-slate-700 dark:bg-slate-900"
        />
      </FilterGroup>

      <Check
        label="仅看新增"
        checked={filters.isNewOnly}
        onChange={() => onChange({ ...filters, isNewOnly: !filters.isNewOnly })}
      />
    </div>
  )
}

function FilterGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <fieldset className="mb-4">
      <legend className="mb-1.5 text-xs font-medium text-slate-500">{title}</legend>
      <div className="space-y-1">{children}</div>
    </fieldset>
  )
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: () => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
      <input type="checkbox" checked={checked} onChange={onChange} className="accent-slate-800" />
      {label}
    </label>
  )
}

function LoadMore({ hasMore, loading, onLoad }: { hasMore: boolean; loading: boolean; onLoad: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const node = ref.current
    if (!node || !hasMore || loading) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) onLoad()
      },
      { rootMargin: '300px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loading, onLoad])

  if (!hasMore && !loading) return null
  return (
    <div ref={ref} className="py-6 text-center">
      <button
        onClick={onLoad}
        disabled={loading}
        className="rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-500 disabled:opacity-50 dark:border-slate-700"
      >
        {loading ? '加载中…' : '加载更多'}
      </button>
    </div>
  )
}

function matchesFilters(item: SearchResultItem, f: ResultFilters): boolean {
  if (f.sources?.length && !f.sources.includes(item.sourceId)) return false
  if (f.importance?.length && (!item.importance || !f.importance.includes(item.importance))) return false
  if (f.credibility?.length && !f.credibility.includes(item.credibility)) return false
  if (f.languages?.length) {
    if (item.language !== 'mixed' && !f.languages.includes(item.language)) return false
  }
  if (f.tags?.length && !item.tags.some((tag) => f.tags!.includes(tag))) return false
  if (f.isNew && !item.isNew) return false
  // 时间筛选只认真实发布时间。收录时间不能把旧内容伪装成“最近发布”。
  if (f.from != null && (item.publishedAt == null || item.publishedAt < f.from)) return false
  if (f.to != null && (item.publishedAt == null || item.publishedAt > f.to)) return false
  return true
}

function sortItems(items: SearchResultItem[], sort: ResultSort): SearchResultItem[] {
  if (sort === 'score') return items
  const sorted = [...items]
  switch (sort) {
    case 'time':
      sorted.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0))
      break
    case 'heat':
      sorted.sort((a, b) => b.heatScore - a.heatScore || (b.id ?? 0) - (a.id ?? 0))
      break
    case 'relevance':
      sorted.sort((a, b) => b.relevance - a.relevance || (b.id ?? 0) - (a.id ?? 0))
      break
    case 'importance':
      sorted.sort(
        (a, b) =>
          IMPORTANCE_ORDER[b.importance ?? 'low'] - IMPORTANCE_ORDER[a.importance ?? 'low'] ||
          (b.id ?? 0) - (a.id ?? 0),
      )
      break
    case 'credibility':
      sorted.sort((a, b) => CRED_ORDER[b.credibility] - CRED_ORDER[a.credibility] || (b.id ?? 0) - (a.id ?? 0))
      break
  }
  return sorted
}

function resultKey(item: SearchResultItem): string {
  try {
    const url = new URL(item.url)
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|spm$|from$|ref$|source$|share_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key)
    }
    url.hash = ''
    url.searchParams.sort()
    return `${url.hostname.replace(/^www\./, '')}${url.pathname.replace(/\/$/, '')}?${url.searchParams}`
  } catch {
    return item.url
  }
}

function mergePartialResults(
  previous: SearchResultItem[],
  incoming: PartialSearchResult[],
): SearchResultItem[] {
  const known = new Set(previous.map(resultKey))
  const fresh: SearchResultItem[] = []
  for (const item of incoming) {
    const provisional: SearchResultItem = {
      id: null,
      sourceId: item.sourceId,
      title: item.title,
      url: item.url,
      snippet: item.snippet ?? null,
      author: item.author ?? null,
      publishedAt: item.publishedAt ?? null,
      discoveredAt: item.discoveredAt ?? null,
      metrics: item.metrics ?? null,
      crossRefs: 1,
      alsoFrom: [],
      relevance: 0,
      importance: null,
      credibility: 'medium',
      credibilityReasons: ['实时结果，等待去重与分析'],
      tags: [],
      language: item.language,
      heatScore: 0.5,
      score: 0,
      aiStatus: 'skipped',
      isNew: false,
      createdAt: item.createdAt,
    }
    const key = resultKey(provisional)
    if (known.has(key)) continue
    known.add(key)
    fresh.push(provisional)
  }
  // 新到达的源插在顶部；正式 search:ranked 到达后整批替换为去重初排结果。
  return [...fresh, ...previous]
}

function parseTags(value: string): string[] {
  return [...new Set(value.split(/[,，]/).map((x) => x.trim()).filter(Boolean))]
}

function serializableFilters(filters: ResultFilters): string {
  return JSON.stringify(filters)
}

function activeFilterCount(filters: FiltersState): number {
  return (
    filters.sources.size +
    filters.importance.size +
    filters.credibility.size +
    filters.languages.size +
    (filters.timeRange === 'all' ? 0 : 1) +
    (filters.isNewOnly ? 1 : 0) +
    parseTags(filters.tagsText).length
  )
}

function toggled<T>(source: Set<T>, value: T): Set<T> {
  const next = new Set(source)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 重排时把初排算出的 alsoFrom 带过去 —— 它不在库里，只存在于本次会话。 */
function alsoFromOf(prev: SearchResultItem[], s: SearchResultItem): string[] {
  const hit = prev.find((p) => (s.id != null && p.id === s.id) || p.url === s.url)
  return hit?.alsoFrom ?? s.alsoFrom ?? []
}
