import type {
  Keyword,
  ProviderInfo,
  ResultFilters,
  ResultPage,
  ResultSort,
  SearchResultItem,
  Summary,
  Usage,
  TrendingItem,
} from './types'

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  const body = (await res.json()) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body
}

export const api = {
  listKeywords: () => req<{ items: Keyword[] }>('/api/keywords').then((r) => r.items),

  createKeyword: (input: {
    text: string
    intervalMinutes?: number
    enabled?: boolean
    providers?: string[] | null
    notify?: boolean
    note?: string | null
    tags?: string[]
  }) =>
    req<{ item: Keyword; duplicate?: boolean }>('/api/keywords', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  updateKeyword: (id: number, patch: Partial<Keyword>) =>
    req<{ item: Keyword }>(`/api/keywords/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then((r) => r.item),

  deleteKeyword: (id: number, purge = false) =>
    req<{ purged: boolean }>(`/api/keywords/${id}?purge=${purge}`, { method: 'DELETE' }),

  batchKeywords: (ids: number[], action: 'enable' | 'disable' | 'delete') =>
    req<{ affected: number }>('/api/keywords/batch', {
      method: 'PATCH',
      body: JSON.stringify({ ids, action }),
    }),

  runKeyword: (id: number) =>
    req<{ queued: boolean; jobId: number | null }>(`/api/keywords/${id}/run`, { method: 'POST' }),

  providers: () => req<{ items: ProviderInfo[] }>('/api/providers').then((r) => r.items),

  trending: () => req<{ items: TrendingItem[] }>('/api/trending').then((r) => r.items),

  /** LLM 用量与预算余额。成本护栏要能被看见，否则「今天为什么没有 AI 评分」无从解释 */
  usage: (days = 30) => req<Usage>(`/api/usage?days=${days}`),

  /** 历史 run 的摘要，回看与分享链接用，不重新调用模型 */
  summary: (runId: number) => req<{ summary: Summary }>(`/api/summaries/${runId}`).then((r) => r.summary),

  /** 站内 FTS5 检索：<50ms、零成本，用于回车后先秒出结果 */
  localSearch: (q: string, limit = 20) =>
    req<{ items: SearchResultItem[]; nextCursor: string | null }>(
      `/api/search?mode=local&q=${encodeURIComponent(q)}&limit=${limit}`,
    ),

  /** 多维筛选 + 排序 + 游标分页。站内搜索默认按稳定 URL 折叠历史重复项。 */
  results: (input: {
    q?: string
    sort?: ResultSort
    filters?: ResultFilters
    cursor?: string | null
    limit?: number
    dedupe?: boolean
  }) => {
    const p = new URLSearchParams()
    if (input.q?.trim()) p.set('q', input.q.trim())
    if (input.sort) p.set('sort', input.sort)
    if (input.filters?.sources?.length) p.set('sources', input.filters.sources.join(','))
    if (input.filters?.importance?.length) p.set('importance', input.filters.importance.join(','))
    if (input.filters?.credibility?.length) p.set('credibility', input.filters.credibility.join(','))
    if (input.filters?.tags?.length) p.set('tags', input.filters.tags.join(','))
    if (input.filters?.languages?.length) p.set('language', input.filters.languages.join(','))
    if (input.filters?.from != null) p.set('from', String(input.filters.from))
    if (input.filters?.to != null) p.set('to', String(input.filters.to))
    if (input.filters?.isNew != null) p.set('isNew', String(input.filters.isNew))
    if (input.cursor) p.set('cursor', input.cursor)
    p.set('limit', String(input.limit ?? 20))
    p.set('dedupe', String(input.dedupe ?? true))
    return req<ResultPage>(`/api/results?${p}`)
  },
}
