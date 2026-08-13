/** 与服务端 ws/hub.ts 的协议保持一致。 */
export type Importance = 'critical' | 'high' | 'medium' | 'low'
export type Credibility = 'high' | 'medium' | 'low'
/** pending 显示骨架；skipped 是「没打算评」（top N 之外或 AI 降级），不显示骨架 */
export type AiStatus = 'pending' | 'done' | 'failed' | 'skipped'

export interface SearchResultItem {
  id?: number | null
  runId?: number
  rank?: number
  sourceId: string
  title: string
  url: string
  snippet: string | null
  author: string | null
  publishedAt: number | null
  discoveredAt: number | null
  metrics: Record<string, number> | null
  crossRefs: number
  alsoFrom: string[]
  relevance: number
  importance: Importance | null
  credibility: Credibility
  credibilityReasons: string[]
  tags: string[]
  language: 'zh' | 'en' | 'mixed'
  /** 源内归一互动热度 0-1；与交叉印证数是两个独立维度。 */
  heatScore: number
  score: number
  aiStatus: AiStatus
  isNew: boolean
  createdAt: number
}

export type ResultSort = 'score' | 'time' | 'heat' | 'relevance' | 'importance' | 'credibility'

export interface ResultFilters {
  sources?: string[]
  importance?: Importance[]
  credibility?: Credibility[]
  tags?: string[]
  languages?: Array<'zh' | 'en'>
  from?: number
  to?: number
  isNew?: boolean
}

export interface ResultPage {
  items: SearchResultItem[]
  nextCursor: string | null
}

export interface PartialSearchResult {
  sourceId: string
  title: string
  url: string
  snippet?: string
  author?: string
  publishedAt?: number
  discoveredAt?: number
  metrics?: Record<string, number>
  language: 'zh' | 'en' | 'mixed'
  createdAt: number
}

export interface SourceStat {
  sourceId: string
  status: string
  count: number
  ms: number
  error?: string
  query?: string
  filteredCount?: number
}

export interface Summary {
  overview: string
  themes: { title: string; detail: string; refs: number[] }[]
  timeline: { date: string; event: string }[]
  relatedQueries: string[]
  runId?: number
  model?: string | null
}

export type ServerMessage =
  | { type: 'search:expanded'; requestId: string; zh: string[]; en: string[]; intent: string; origin: string }
  | { type: 'search:partial'; requestId: string; sourceId: string; count: number; results: PartialSearchResult[] }
  | {
      type: 'search:ranked'
      requestId: string
      runId: number
      results: SearchResultItem[]
      stats: SourceStat[]
    }
  | { type: 'search:scored'; requestId: string; runId: number; results: SearchResultItem[] }
  | { type: 'search:summary'; requestId: string; delta: string }
  | { type: 'search:summary:done'; requestId: string; summary: Summary; reused: boolean }
  | { type: 'search:done'; requestId: string; runId: number; stats: SourceStat[] }
  | { type: 'search:error'; requestId: string; message: string }
  | { type: 'ai:status'; requestId?: string; available: boolean; reason?: string; text?: string }
  | { type: 'provider:status'; sourceId: string; status: string; detail?: string }
  | {
      type: 'keyword:update'
      eventId: number
      keywordId: number
      keywordText: string
      newCount: number
      topItems: { title: string; url: string; sourceId: string; importance?: Importance | null }[]
      createdAt: number
      replayed?: boolean
    }
  | { type: 'connection:ready'; serverTime: number; lastSeenAt: number; replayed: number }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number }

export interface Usage {
  available: boolean
  reason: string | null
  reasonText: string | null
  budget: { dailyUsd: number; spentTodayUsd: number; remainingUsd: number }
  models: { expand: string; evaluate: string; summary: string }
  total: {
    calls: number
    inputTokens: number
    outputTokens: number
    cacheWriteTokens: number
    cacheReadTokens: number
    costUsd: number
  }
  daily: { date: string; costUsd: number; calls: number }[]
  batch: { enabled: boolean; items: { status: string; n: number }[] }
}

export interface Keyword {
  id: number
  text: string
  enabled: boolean
  intervalMinutes: number
  providers: string[] | null
  notify: boolean
  note: string | null
  tags: string[]
  lastRunAt: number | null
  nextRunAt: number | null
  createdAt: number
  updatedAt: number
  newCount: number
  totalSeen: number
  job: KeywordJob | null
}

export interface KeywordJob {
  id: number
  status: 'pending' | 'running' | 'failed'
  attempts: number
  maxAttempts: number
  runAt: number
  lockedAt: number | null
  lastError: string | null
}

export interface ProviderInfo {
  id: string
  name: string
  kind: string
  language: string
  authority: number
  capabilities: Array<'search' | 'trending'>
  timeoutMs: number
  circuitOpenUntil: number | null
  failCount: number
  zeroStreak: number
  lastOkAt: number | null
  lastResultCount: number | null
  lastError: string | null
  quotaRemaining: number
}

export interface TrendingItem {
  title: string
  url: string
  snippet?: string
  publishedAt?: number
  metrics?: Record<string, number>
  sourceId: string
}

export const SOURCE_LABEL: Record<string, string> = {
  hackernews: 'HN',
  juejin: '掘金',
  bing: 'Bing',
  arxiv: 'arXiv',
  bilibili: 'B站',
  '36kr': '36氪',
  weibo: '微博',
}

export const SOURCE_COLOR: Record<string, string> = {
  hackernews: 'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300',
  juejin: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300',
  bing: 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300',
  arxiv: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300',
  bilibili: 'bg-pink-100 text-pink-800 dark:bg-pink-950 dark:text-pink-300',
  '36kr': 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950 dark:text-cyan-300',
  weibo: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300',
}

/**
 * 重要性标签。只有 critical / high 用彩色 —— 全部标成彩色等于没有分级，
 * 视觉上要一眼能挑出「值得现在读」的那两三条。
 */
export const IMPORTANCE_LABEL: Record<Importance, string> = {
  critical: '重大',
  high: '重要',
  medium: '一般',
  low: '次要',
}

export const IMPORTANCE_STYLE: Record<Importance, string> = {
  critical: 'bg-rose-600 text-white dark:bg-rose-500',
  high: 'bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200',
  medium: 'text-slate-500 dark:text-slate-400',
  low: 'text-slate-400 dark:text-slate-500',
}
