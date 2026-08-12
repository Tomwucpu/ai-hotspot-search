import { sql, tx } from '../db/index.js'
import { scoreAll, type CredLevel, type Importance, type ScoreInput } from './rank.js'
import type { RawResult } from '../providers/types.js'

/**
 * 用 AI 评分重算一次 run 的综合分。
 *
 * 为什么整 run 一起重算，而不是逐条改分：互动量是**源内 z-score**，
 * 它依赖同一批里其它条目的分布。只改被 AI 评过的那几条，
 * 分数体系就会分裂成「新算法的 30 条」和「旧算法的其余条」两半。
 *
 * 这个函数对没有 AI 评分的条目同样正确 —— 它们走规则兜底，
 * 算出来与 base_score 一致。所以随时调用都是安全的。
 */
export function rescoreRun(runId: number, nowMs = Date.now()): number {
  const rows = sql<{
    id: number
    source_id: string
    title: string
    url: string
    published_at: number | null
    metrics: string | null
    cross_refs: number
    ai_status: string
    relevance: number | null
    importance: string | null
    credibility: string | null
  }>(
    `SELECT id, source_id, title, url, published_at, metrics, cross_refs,
            ai_status, relevance, importance, credibility
       FROM results WHERE run_id = ?`,
  ).all(runId)

  if (!rows.length) return 0

  const inputs: ScoreInput[] = rows.map((r) => {
    const done = r.ai_status === 'done'
    return {
      sourceId: r.source_id,
      title: r.title,
      url: r.url,
      publishedAt: r.published_at ?? undefined,
      metrics: parseMetrics(r.metrics),
      crossRefs: r.cross_refs,
      relevance: r.relevance ?? 0,
      // 只有 AI 真的评过才用等级；否则留空让 scoreAll 走规则代理，
      // 避免把「还没评」误当成「AI 认为它 low」。
      importance: done ? (r.importance as Importance | null) : null,
      credibility: done ? (r.credibility as CredLevel | null) : null,
    }
  })

  const scores = scoreAll(inputs, nowMs)
  const stmt = sql(`UPDATE results SET score = ? WHERE id = ?`)
  tx(() => rows.forEach((r, i) => stmt.run(scores[i]!, r.id)))
  return rows.length
}

function parseMetrics(s: string | null): RawResult['metrics'] {
  if (!s) return undefined
  try {
    return JSON.parse(s) as RawResult['metrics']
  } catch {
    return undefined
  }
}
