export interface RawResult {
  title: string
  url: string
  snippet?: string
  author?: string
  publishedAt?: number // epoch ms
  /** 搜索源的索引/刷新时间，不等同于内容发布时间。 */
  discoveredAt?: number // epoch ms
  metrics?: {
    points?: number
    comments?: number
    views?: number
    likes?: number
  }
  sourceId: string
}

export interface SearchOpts {
  limit?: number
  signal?: AbortSignal
  timeoutMs?: number
}

export interface SearchProvider {
  id: string
  name: string
  /** api = 官方/稳定接口；scraper = 抓页面或非公开接口，限流与缓存都更保守 */
  kind: 'api' | 'scraper'
  /** 权威度基线（0-1），参与可信度启发式。官方 > 社区 > 聚合。 */
  authority: number
  /** 主要语种，用于 Query Expansion 后的分派 */
  language: 'zh' | 'en' | 'mixed'
  /** 默认同时参与实时搜索与定时关键词；微博只支持 trending。 */
  capabilities?: Array<'search' | 'trending'>
  timeoutMs: number
  search(q: string, opts?: SearchOpts): Promise<RawResult[]>
}

/** 解析器契约：给定原始响应体产出结果数组。单独抽出来是为了能用 fixture 直接单测。 */
export type Parser = (body: string) => RawResult[]
