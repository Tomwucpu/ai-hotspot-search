import { sql } from '../db/index.js'

/**
 * results 行 ↔ 前端 DTO。
 *
 * 单独成模块是为了让 routes 与 ai 两边共用同一份映射，而不是各写一遍：
 * WS 推的「AI 评分完成」和 HTTP 拉的列表必须是同一个形状，否则前端要维护两套解析。
 */

export interface ResultRow {
  id: number
  run_id: number
  source_id: string
  title: string
  url: string
  snippet: string | null
  author: string | null
  published_at: number | null
  metrics: string | null
  cross_refs: number
  is_new: number
  ai_status: string
  relevance: number | null
  importance: string | null
  credibility: string | null
  credibility_reasons: string | null
  tags: string | null
  score: number
}

export interface ResultDto {
  id: number
  runId: number
  sourceId: string
  title: string
  url: string
  snippet: string | null
  author: string | null
  publishedAt: number | null
  metrics: Record<string, number> | null
  crossRefs: number
  isNew: boolean
  aiStatus: string
  relevance: number | null
  importance: string | null
  credibility: string | null
  credibilityReasons: string[]
  tags: string[]
  score: number
}

/** JSON 列在这里统一解开，前端不碰字符串。解析失败给空数组而不是抛。 */
function jsonArray(s: string | null): string[] {
  if (!s) return []
  try {
    const v = JSON.parse(s) as unknown
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}

export function toResultDto(r: ResultRow): ResultDto {
  return {
    id: r.id,
    runId: r.run_id,
    sourceId: r.source_id,
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    author: r.author,
    publishedAt: r.published_at,
    metrics: r.metrics ? (JSON.parse(r.metrics) as Record<string, number>) : null,
    crossRefs: r.cross_refs,
    isNew: !!r.is_new,
    aiStatus: r.ai_status,
    relevance: r.relevance,
    importance: r.importance,
    credibility: r.credibility,
    credibilityReasons: jsonArray(r.credibility_reasons),
    tags: jsonArray(r.tags),
    score: r.score,
  }
}

export function loadRunResults(runId: number, limit = 200): ResultRow[] {
  return sql<ResultRow>(
    `SELECT * FROM results WHERE run_id = ? ORDER BY score DESC, id DESC LIMIT ?`,
  ).all(runId, limit)
}
