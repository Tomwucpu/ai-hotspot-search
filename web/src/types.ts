/** 与服务端 ws/hub.ts 的协议保持一致。 */
export interface SearchResultItem {
  rank?: number
  sourceId: string
  title: string
  url: string
  snippet: string | null
  author: string | null
  publishedAt: number | null
  metrics: Record<string, number> | null
  crossRefs: number
  alsoFrom: string[]
  relevance: number
  credibility: 'high' | 'medium' | 'low'
  credibilityReasons: string[]
  score: number
  aiStatus: string
}

export interface SourceStat {
  sourceId: string
  status: string
  count: number
  ms: number
  error?: string
}

export type ServerMessage =
  | { type: 'search:partial'; requestId: string; sourceId: string; count: number; results: unknown[] }
  | { type: 'search:ranked'; requestId: string; runId: number; results: SearchResultItem[] }
  | { type: 'search:summary'; requestId: string; delta: string }
  | { type: 'search:done'; requestId: string; runId: number; stats: SourceStat[] }
  | { type: 'search:error'; requestId: string; message: string }
  | { type: 'provider:status'; sourceId: string; status: string; detail?: string }
  | {
      type: 'keyword:update'
      keywordId: number
      keywordText: string
      newCount: number
      topItems: { title: string; url: string; sourceId: string }[]
    }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number }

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
}

export interface ProviderInfo {
  id: string
  name: string
  kind: string
  language: string
  authority: number
  circuitOpenUntil: number | null
  failCount: number
  zeroStreak: number
  lastOkAt: number | null
  lastResultCount: number | null
  lastError: string | null
  quotaRemaining: number
}

export const SOURCE_LABEL: Record<string, string> = {
  hackernews: 'HN',
  juejin: '掘金',
  bing: 'Bing',
  arxiv: 'arXiv',
}

export const SOURCE_COLOR: Record<string, string> = {
  hackernews: 'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300',
  juejin: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300',
  bing: 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300',
  arxiv: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300',
}
