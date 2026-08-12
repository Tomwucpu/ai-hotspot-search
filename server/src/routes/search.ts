import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { sql } from '../db/index.js'
import { runSearch } from '../pipeline/search.js'
import { circuit } from '../http/circuit.js'
import { rateLimiter } from '../http/rateLimiter.js'
import { providers } from '../providers/index.js'
import { queue } from '../jobs/queue.js'

/** 结果行 → 前端 DTO。JSON 列在这里统一解开，前端不碰字符串。 */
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
  score: number
}

interface ResultRow {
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
  score: number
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
    credibilityReasons: r.credibility_reasons ? (JSON.parse(r.credibility_reasons) as string[]) : [],
    score: r.score,
  }
}

const SORTS = {
  score: 'r.score DESC, r.id DESC',
  time: 'COALESCE(r.published_at, r.created_at) DESC, r.id DESC',
  relevance: 'r.relevance DESC, r.id DESC',
  credibility: `CASE r.credibility WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, r.id DESC`,
  importance: `CASE r.importance WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, r.id DESC`,
  heat: 'r.cross_refs DESC, r.score DESC, r.id DESC',
} as const

export const searchRoutes = new Hono()
  /**
   * 实时 fan-out。前端主路径走 WS（能拿到分阶段推送），
   * 这个 HTTP 端点留给脚本调用与调试。
   */
  .get(
    '/search',
    zValidator(
      'query',
      z.object({
        q: z.string().min(1),
        mode: z.enum(['live', 'local']).default('live'),
        providers: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      }),
    ),
    async (c) => {
      const { q, mode, providers: ps, limit } = c.req.valid('query')

      if (mode === 'local') {
        // 站内 FTS5：<50ms、零成本。trigram 分词器对中文有效。
        const rows = sql<ResultRow>(
          `SELECT r.* FROM results r
             JOIN results_fts f ON f.rowid = r.id
            WHERE results_fts MATCH ?
            ORDER BY r.score DESC, r.id DESC LIMIT ?`,
        ).all(q, limit)
        return c.json({ mode, items: rows.map(toResultDto) })
      }

      const outcome = await runSearch({
        q,
        trigger: 'live',
        providerIds: ps ? ps.split(',') : null,
      })
      const rows = sql<ResultRow>(
        `SELECT * FROM results WHERE run_id = ? ORDER BY score DESC, id DESC LIMIT ?`,
      ).all(outcome.runId, limit)
      return c.json({ mode, runId: outcome.runId, stats: outcome.stats, items: rows.map(toResultDto) })
    },
  )

  /** 多维排序 + 多维筛选 + 游标分页 */
  .get(
    '/results',
    zValidator(
      'query',
      z.object({
        sort: z.enum(['score', 'time', 'heat', 'relevance', 'importance', 'credibility']).default('score'),
        sources: z.string().optional(),
        importance: z.string().optional(),
        credibility: z.string().optional(),
        keywordId: z.coerce.number().int().optional(),
        runId: z.coerce.number().int().optional(),
        from: z.coerce.number().int().optional(),
        to: z.coerce.number().int().optional(),
        isNew: z.enum(['true', 'false']).optional(),
        q: z.string().optional(),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      }),
    ),
    (c) => {
      const v = c.req.valid('query')
      const where: string[] = []
      const params: unknown[] = []

      if (v.sources) {
        const list = v.sources.split(',')
        where.push(`r.source_id IN (${list.map(() => '?').join(',')})`)
        params.push(...list)
      }
      if (v.importance) {
        const list = v.importance.split(',')
        where.push(`r.importance IN (${list.map(() => '?').join(',')})`)
        params.push(...list)
      }
      if (v.credibility) {
        const list = v.credibility.split(',')
        where.push(`r.credibility IN (${list.map(() => '?').join(',')})`)
        params.push(...list)
      }
      if (v.keywordId) {
        where.push(`r.run_id IN (SELECT id FROM search_runs WHERE keyword_id = ?)`)
        params.push(v.keywordId)
      }
      if (v.runId) {
        where.push(`r.run_id = ?`)
        params.push(v.runId)
      }
      if (v.from) {
        where.push(`COALESCE(r.published_at, r.created_at) >= ?`)
        params.push(v.from)
      }
      if (v.to) {
        where.push(`COALESCE(r.published_at, r.created_at) <= ?`)
        params.push(v.to)
      }
      if (v.isNew) {
        where.push(`r.is_new = ?`)
        params.push(v.isNew === 'true' ? 1 : 0)
      }

      let join = ''
      if (v.q) {
        join = `JOIN results_fts f ON f.rowid = r.id`
        where.push(`results_fts MATCH ?`)
        params.push(v.q)
      }

      /**
       * 游标分页而非 offset：score 会被 AI 异步写回改变，
       * offset 在翻页过程中会导致条目重复或整条跳过。
       * 游标编码 (排序值, id)，保证严格单调。
       */
      const cursor = decodeCursor(v.cursor)
      if (cursor) {
        const cmp = cursorPredicate(v.sort)
        where.push(cmp.sql)
        params.push(...cmp.params(cursor))
      }

      const rows = sql<ResultRow>(
        `SELECT r.* FROM results r ${join}
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY ${SORTS[v.sort]} LIMIT ?`,
      ).all(...params, v.limit + 1)

      const hasMore = rows.length > v.limit
      const page = hasMore ? rows.slice(0, v.limit) : rows
      const last = page[page.length - 1]

      return c.json({
        items: page.map(toResultDto),
        nextCursor: hasMore && last ? encodeCursor(sortValue(last, v.sort), last.id) : null,
      })
    },
  )

  .get('/runs/:id', zValidator('param', z.object({ id: z.coerce.number().int() })), (c) => {
    const id = c.req.valid('param').id
    const run = sql<{ id: number; keyword_text: string; trigger: string; started_at: number; finished_at: number | null; status: string; stats: string | null }>(
      `SELECT id, keyword_text, trigger, started_at, finished_at, status, stats FROM search_runs WHERE id = ?`,
    ).get(id)
    if (!run) return c.json({ error: 'run 不存在' }, 404)
    const rows = sql<ResultRow>(
      `SELECT * FROM results WHERE run_id = ? ORDER BY score DESC, id DESC`,
    ).all(id)
    return c.json({
      run: { ...run, stats: run.stats ? JSON.parse(run.stats) : null },
      items: rows.map(toResultDto),
    })
  })

  /** 源健康状态：熔断、连续 0 条、剩余配额 */
  .get('/providers', (c) =>
    c.json({
      items: providers.map((p) => {
        const h = circuit.all().find((x) => x.source_id === p.id)
        return {
          id: p.id,
          name: p.name,
          kind: p.kind,
          language: p.language,
          authority: p.authority,
          circuitOpenUntil: circuit.openUntil(p.id),
          failCount: h?.fail_count ?? 0,
          zeroStreak: h?.zero_streak ?? 0,
          lastOkAt: h?.last_ok_at ?? null,
          lastResultCount: h?.last_result_count ?? null,
          lastError: h?.last_error ?? null,
          quotaRemaining: rateLimiter.remaining(p.id),
        }
      }),
    }),
  )

  .get('/jobs', (c) => c.json({ stats: queue.stats() }))

function sortValue(r: ResultRow, sort: keyof typeof SORTS): number {
  switch (sort) {
    case 'time':
      return r.published_at ?? 0
    case 'relevance':
      return r.relevance ?? 0
    case 'heat':
      return r.cross_refs
    case 'credibility':
      return r.credibility === 'high' ? 3 : r.credibility === 'medium' ? 2 : 1
    case 'importance':
      return { critical: 4, high: 3, medium: 2, low: 1 }[r.importance ?? 'low'] ?? 1
    default:
      return r.score
  }
}

function encodeCursor(value: number, id: number): string {
  return Buffer.from(`${value}|${id}`).toString('base64url')
}

function decodeCursor(s: string | undefined): { value: number; id: number } | null {
  if (!s) return null
  try {
    const [v, i] = Buffer.from(s, 'base64url').toString().split('|')
    const value = Number(v)
    const id = Number(i)
    return Number.isFinite(value) && Number.isFinite(id) ? { value, id } : null
  } catch {
    return null
  }
}

/** 与 ORDER BY 严格对应的游标条件，否则会漏行或重复 */
function cursorPredicate(sort: keyof typeof SORTS): {
  sql: string
  params: (c: { value: number; id: number }) => unknown[]
} {
  const expr: Record<keyof typeof SORTS, string> = {
    score: 'r.score',
    time: 'COALESCE(r.published_at, r.created_at)',
    relevance: 'r.relevance',
    heat: 'r.cross_refs',
    credibility: `CASE r.credibility WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`,
    importance: `CASE r.importance WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`,
  }
  const e = expr[sort]
  return {
    sql: `(${e} < ? OR (${e} = ? AND r.id < ?))`,
    params: (c) => [c.value, c.value, c.id],
  }
}
