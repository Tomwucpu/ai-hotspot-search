import type { ModelParams } from './client.js'

import { config } from '../config.js'
import { sql, tx, now } from '../db/index.js'
import { providerMap } from '../providers/index.js'
import { callJson } from './client.js'
import { EVALUATE_SYSTEM } from './prompts.js'
import { EVALUATION_SCHEMA, evaluationSchema, type EvaluationItem } from './schemas.js'

/**
 * 批量评估 —— 一次调用同时打相关性、重要性、可信度三个维度。
 *
 * 「一次调用打一批」是这里唯一重要的决定：逐条调用 30 次和批量调用 1 次，
 * 结果质量差别不大，成本差 30 倍。批量还有一个附带好处 ——
 * 模型能看到同一批里的其它条目，重要性分级才有横向比较的基准。
 */

/** 送进模型的条目。字段全部来自 results 行，不额外抓取。 */
export interface EvalCandidate {
  rowId: number
  idx: number
  sourceId: string
  title: string
  url: string
  snippet: string | null
  publishedAt: number | null
  metrics: Record<string, number> | null
  crossRefs: number
}

/**
 * 取一次 run 里还没评过的 top N。
 *
 * 按 score 取而不是全量：排在 30 名以后的条目用户基本看不到，
 * 为它们付 LLM 的钱是纯浪费。取不到的那些会被标成 skipped，前端据此不显示骨架屏。
 */
export function loadCandidates(runId: number, limit = config.ai.evalTopN): EvalCandidate[] {
  const rows = sql<{
    id: number
    source_id: string
    title: string
    url: string
    snippet: string | null
    published_at: number | null
    metrics: string | null
    cross_refs: number
  }>(
    `SELECT id, source_id, title, url, snippet, published_at, metrics, cross_refs
       FROM results WHERE run_id = ? AND ai_status = 'pending'
      ORDER BY score DESC, id DESC LIMIT ?`,
  ).all(runId, limit)

  return rows.map((r, i) => ({
    rowId: r.id,
    idx: i,
    sourceId: r.source_id,
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    publishedAt: r.published_at,
    metrics: r.metrics ? (JSON.parse(r.metrics) as Record<string, number>) : null,
    crossRefs: r.cross_refs,
  }))
}

const SNIPPET_MAX = 220

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

function dateOf(ts: number | null): string {
  return ts ? new Date(ts).toISOString().slice(0, 10) : '时间未知'
}

function metricsOf(m: Record<string, number> | null): string {
  if (!m) return ''
  const parts: string[] = []
  if (m.points) parts.push(`${m.points} 分`)
  if (m.likes) parts.push(`${m.likes} 赞`)
  if (m.comments) parts.push(`${m.comments} 评论`)
  if (m.views) parts.push(`${m.views} 阅读`)
  return parts.join(' ')
}

/**
 * 渲染成带编号的纯文本而不是 JSON：同样的信息量少花约三成 token，
 * 而且模型对「[3] 标题 / 来源 / 摘要」这种排版的注意力比对嵌套 JSON 更稳。
 */
export function renderCandidates(query: string, intent: string, items: EvalCandidate[]): string {
  const lines = items.map((c) => {
    const p = providerMap.get(c.sourceId)
    const meta = [
      p?.name ?? c.sourceId,
      hostOf(c.url),
      dateOf(c.publishedAt),
      c.crossRefs > 1 ? `交叉印证 ${c.crossRefs} 源` : '单一来源',
      metricsOf(c.metrics),
    ]
      .filter(Boolean)
      .join(' · ')
    const snippet = (c.snippet ?? '').replace(/\s+/g, ' ').slice(0, SNIPPET_MAX)
    return `[${c.idx}] ${c.title}\n    ${meta}${snippet ? `\n    摘要：${snippet}` : ''}`
  })

  return `查询词：${query}\n查询意图：${intent}\n共 ${items.length} 条：\n\n${lines.join('\n\n')}`
}

export function buildEvalParams(
  query: string,
  intent: string,
  items: EvalCandidate[],
): ModelParams {
  return {
    model: config.ai.evalModel,
    // 每条约 150-250 输出 token（含依据与标签）。给够余量，
    // 截断的话整段 JSON 都解析不出来，等于这次钱白花。
    // 推理模型思考会吃掉一部分 max_tokens，多留余量。
    max_tokens: Math.min(24_000, 1_500 + items.length * 300),
    system: EVALUATE_SYSTEM,
    messages: [{ role: 'user', content: renderCandidates(query, intent, items) }],
    schema: EVALUATION_SCHEMA,
    reasoning_effort: (config.ai.reasoningEffort as 'low' | 'medium' | 'high') || undefined,
  }
}

/** 解析模型返回。整段解析失败才算失败；单条不合规由 zod 逐条丢弃。 */
export function parseEvaluation(text: string): EvaluationItem[] {
  const parsed = evaluationSchema.safeParse(JSON.parse(text))
  if (!parsed.success) throw new Error(`评估结果不符合 schema：${parsed.error.issues[0]?.message}`)
  return parsed.data.items
}

export async function evaluateNow(
  query: string,
  intent: string,
  items: EvalCandidate[],
  signal?: AbortSignal,
): Promise<EvaluationItem[]> {
  return callJson<EvaluationItem[]>(buildEvalParams(query, intent, items), parseEvaluation, { signal })
}

/**
 * 回填评分。
 *
 * 只需要 (rowId, idx) 的配对：实时路径直接传候选集，Batches 路径传提交时存下的行 id，
 * 两边共用这一个写回实现。
 *
 * 模型偶尔会漏条、重复 idx 或返回越界 idx —— 这里按 idx 精确配对，
 * 配不上的条目标成 failed 而不是丢着不管：ai_status 一直停在 pending，
 * 前端的骨架屏就会永远转下去。
 */
export function applyEvaluation(
  items: { rowId: number; idx: number }[],
  verdicts: EvaluationItem[],
): number {
  const byIdx = new Map<number, EvaluationItem>()
  for (const v of verdicts) if (!byIdx.has(v.idx)) byIdx.set(v.idx, v)

  const done = sql(
    `UPDATE results SET ai_status='done', relevance=?, importance=?, credibility=?,
       credibility_reasons=?, tags=? WHERE id = ?`,
  )
  const failed = sql(`UPDATE results SET ai_status='failed' WHERE id = ?`)

  let applied = 0
  tx(() => {
    for (const c of items) {
      const v = byIdx.get(c.idx)
      if (!v) {
        failed.run(c.rowId)
        continue
      }
      done.run(
        v.relevance,
        v.importance,
        v.credibility,
        JSON.stringify(v.credibilityReasons),
        JSON.stringify(v.tags),
        c.rowId,
      )
      applied++
    }
  })
  return applied
}

/**
 * 复用同一关键词近期已评过的结论。
 *
 * 相关性是**查询相关**的 —— 同一篇文章在「Sora」下高度相关，在「Rust」下可能是噪声，
 * 所以复用必须限定同一 keyword_norm，不能只按 url_hash 匹配。
 * 命中的条目直接变成 done，不进这次的调用批次。
 */
export function reuseEvaluations(runId: number, keywordNorm: string): number {
  if (!keywordNorm || config.ai.reuseTtlMs <= 0) return 0

  const prior = sql<{
    url_hash: string
    relevance: number | null
    importance: string | null
    credibility: string | null
    credibility_reasons: string | null
    tags: string | null
  }>(
    `SELECT r.url_hash, r.relevance, r.importance, r.credibility, r.credibility_reasons, r.tags
       FROM results r JOIN search_runs s ON s.id = r.run_id
      WHERE s.keyword_norm = ? AND r.run_id <> ? AND r.ai_status = 'done' AND r.created_at >= ?
      ORDER BY r.created_at DESC`,
  ).all(keywordNorm, runId, now() - config.ai.reuseTtlMs)

  if (!prior.length) return 0

  // 同一 url_hash 可能被评过多次，ORDER BY created_at DESC 保证第一条就是最新的
  const byHash = new Map<string, (typeof prior)[number]>()
  for (const p of prior) if (!byHash.has(p.url_hash)) byHash.set(p.url_hash, p)

  const pending = sql<{ id: number; url_hash: string }>(
    `SELECT id, url_hash FROM results WHERE run_id = ? AND ai_status = 'pending'`,
  ).all(runId)

  const stmt = sql(
    `UPDATE results SET ai_status='done', relevance=?, importance=?, credibility=?,
       credibility_reasons=?, tags=? WHERE id = ?`,
  )
  let n = 0
  tx(() => {
    for (const row of pending) {
      const p = byHash.get(row.url_hash)
      if (!p) continue
      stmt.run(p.relevance, p.importance, p.credibility, p.credibility_reasons, p.tags, row.id)
      n++
    }
  })
  return n
}

/** AI 不可用或超出 top N 时：明确标记为「没打算评」，区别于「评失败」。 */
export function markSkipped(runId: number): number {
  return sql(`UPDATE results SET ai_status='skipped' WHERE run_id = ? AND ai_status='pending'`).run(
    runId,
  ).changes
}

export function markFailed(rowIds: number[]): void {
  if (!rowIds.length) return
  const stmt = sql(`UPDATE results SET ai_status='failed' WHERE id = ?`)
  tx(() => rowIds.forEach((id) => stmt.run(id)))
}
