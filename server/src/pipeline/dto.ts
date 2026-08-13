import { sql } from '../db/index.js'
import { detectLanguage, type TextLanguage } from '../lib/text.js'
import type { CredLevel, Importance } from './rank.js'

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
  discovered_at: number | null
  metrics: string | null
  cross_refs: number
  is_new: number
  ai_status: string
  relevance: number | null
  importance: string | null
  credibility: string | null
  credibility_reasons: string | null
  tags: string | null
  language: string | null
  heat_score: number
  score: number
  created_at: number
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
  discoveredAt: number | null
  metrics: Record<string, number> | null
  crossRefs: number
  isNew: boolean
  aiStatus: 'pending' | 'done' | 'failed' | 'skipped'
  relevance: number
  importance: Importance | null
  credibility: CredLevel
  credibilityReasons: string[]
  tags: string[]
  language: TextLanguage
  heatScore: number
  score: number
  createdAt: number
  /** 跨源成员没有逐条落库，历史 DTO 只能保留客观的 crossRefs，来源列表留空。 */
  alsoFrom: string[]
}

/** JSON 列在这里统一解开，前端不碰字符串。解析失败给空值而不是抛。 */
function jsonArray(s: string | null): string[] {
  if (!s) return []
  try {
    const v = JSON.parse(s) as unknown
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}

function jsonObject(s: string | null): Record<string, number> | null {
  if (!s) return null
  try {
    const v = JSON.parse(s) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : null
  } catch {
    return null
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
    discoveredAt: r.discovered_at,
    metrics: jsonObject(r.metrics),
    crossRefs: r.cross_refs,
    isNew: !!r.is_new,
    aiStatus: r.ai_status as ResultDto['aiStatus'],
    relevance: r.relevance ?? 0,
    importance: r.importance as Importance | null,
    credibility: (r.credibility as CredLevel | null) ?? 'medium',
    credibilityReasons: jsonArray(r.credibility_reasons),
    tags: jsonArray(r.tags),
    language: (r.language as TextLanguage | null) ?? detectLanguage(`${r.title}\n${r.snippet ?? ''}`),
    heatScore: r.heat_score,
    score: r.score,
    createdAt: r.created_at,
    alsoFrom: [],
  }
}

export function loadRunResults(runId: number, limit = 200): ResultRow[] {
  return sql<ResultRow>(
    `SELECT * FROM results WHERE run_id = ? ORDER BY score DESC, id DESC LIMIT ?`,
  ).all(runId, limit)
}
