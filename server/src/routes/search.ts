import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { sql } from '../db/index.js'
import { runSearch } from '../pipeline/search.js'
import { toResultDto, type ResultRow } from '../pipeline/dto.js'
import { circuit } from '../http/circuit.js'
import { rateLimiter } from '../http/rateLimiter.js'
import { providers, trendingProviders } from '../providers/index.js'
import { queue } from '../jobs/queue.js'
import { loadSummary } from '../ai/summarize.js'
import { toHalfWidth } from '../lib/text.js'
import type { RawResult } from '../providers/types.js'

export { toResultDto, type ResultDto } from '../pipeline/dto.js'

const SORTS = {
  score: 'r.score DESC, r.id DESC',
  time: 'COALESCE(r.published_at, r.created_at) DESC, r.id DESC',
  relevance: 'COALESCE(r.relevance, 0) DESC, r.id DESC',
  credibility: `CASE r.credibility WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, r.id DESC`,
  importance: `CASE r.importance WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, r.id DESC`,
  heat: 'r.heat_score DESC, r.id DESC',
} as const

type Sort = keyof typeof SORTS

interface ResultQuery {
  sort: Sort
  sources?: string
  importance?: string
  credibility?: string
  tags?: string
  language?: string
  keywordId?: number
  runId?: number
  from?: number
  to?: number
  isNew?: 'true' | 'false'
  q?: string
  dedupe: 'true' | 'false'
  cursor?: string
  limit: number
}

interface ResultPage {
  items: ReturnType<typeof toResultDto>[]
  nextCursor: string | null
}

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
        // 与 /results 共用一份全文检索实现，避免短词、引号和去重语义在两个入口分叉。
        const page = queryResults({ sort: 'score', q, dedupe: 'true', limit })
        return c.json({ mode, items: page.items, nextCursor: page.nextCursor })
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
        tags: z.string().optional(),
        language: z.string().optional(),
        keywordId: z.coerce.number().int().optional(),
        runId: z.coerce.number().int().optional(),
        from: z.coerce.number().int().optional(),
        to: z.coerce.number().int().optional(),
        isNew: z.enum(['true', 'false']).optional(),
        q: z.string().optional(),
        /** 站内搜索默认开启：同一 URL 被定时抓取多次时只展示最优的一条。 */
        dedupe: z.enum(['true', 'false']).default('false'),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      }),
    ),
    (c) => {
      return c.json(queryResults(c.req.valid('query')))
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
      // 摘要随 run 落库，历史回看不重新付一次 LLM 的钱
      summary: loadSummary(id),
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
          capabilities: p.capabilities ?? ['search'],
          timeoutMs: p.timeoutMs,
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

  .get('/trending', async (c) => {
    const items = await Promise.all(
      trendingProviders.map(async (provider) => {
        const started = Date.now()
        const cached = readTrendingCache(provider.id)
        if (cached?.fresh) return cached.items
        if (circuit.isOpen(provider.id)) return cached?.items ?? []
        if (!rateLimiter.tryAcquire(provider.id)) return cached?.items ?? []
        try {
          const results = await provider.search('', { limit: 50 })
          circuit.recordSuccess(provider.id, results.length)
          writeTrendingCache(provider.id, results)
          return results
        } catch (error) {
          circuit.recordFailure(provider.id, error)
          console.warn(
            `[trending] ${provider.id} ${Date.now() - started}ms 失败：${error instanceof Error ? error.message : String(error)}`,
          )
          return cached?.items ?? []
        }
      }),
    )
    return c.json({ items: items.flat() })
  })

  .get('/jobs', (c) => c.json({ stats: queue.stats() }))

interface TrendingCacheRow {
  payload: string
  expires_at: number
}

function readTrendingCache(sourceId: string): { fresh: boolean; items: RawResult[] } | null {
  const row = sql<TrendingCacheRow>(
    `SELECT payload, expires_at FROM cache WHERE keyword_norm = ? AND source_id = ?`,
  ).get('__trending__', sourceId)
  if (!row) return null
  try {
    return { fresh: row.expires_at > Date.now(), items: JSON.parse(row.payload) as RawResult[] }
  } catch {
    return null
  }
}

function writeTrendingCache(sourceId: string, items: RawResult[]): void {
  const current = Date.now()
  sql(
    `INSERT INTO cache (keyword_norm, source_id, payload, created_at, expires_at) VALUES (?,?,?,?,?)
     ON CONFLICT(keyword_norm, source_id) DO UPDATE SET payload=excluded.payload,
       created_at=excluded.created_at, expires_at=excluded.expires_at`,
  ).run('__trending__', sourceId, JSON.stringify(items), current, current + 10 * 60_000)
}

function sortValue(r: ResultRow, sort: keyof typeof SORTS): number {
  switch (sort) {
    case 'time':
      return r.published_at ?? r.created_at
    case 'relevance':
      return r.relevance ?? 0
    case 'heat':
      return r.heat_score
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
    relevance: 'COALESCE(r.relevance, 0)',
    heat: 'r.heat_score',
    credibility: `CASE r.credibility WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`,
    importance: `CASE r.importance WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`,
  }
  const e = expr[sort]
  return {
    sql: `(${e} < ? OR (${e} = ? AND r.id < ?))`,
    params: (c) => [c.value, c.value, c.id],
  }
}

/**
 * 多维筛选 + FTS5 + 游标分页的唯一实现。
 *
 * dedupe=true 时先在过滤后的集合内按 url_hash 选出排序最优的一行，再套游标。
 * 否则一个每 30 分钟执行的关键词会把同一篇文章重复几十次，站内搜索几乎不可读。
 */
function queryResults(v: ResultQuery): ResultPage {
  const where: string[] = []
  const params: unknown[] = []

  addInFilter(where, params, 'r.source_id', csv(v.sources))
  addInFilter(where, params, 'r.importance', csv(v.importance))
  addInFilter(where, params, 'r.credibility', csv(v.credibility))

  const languages = csv(v.language)
  if (languages.length) {
    const values = [...languages]
    if (languages.some((x) => x === 'zh' || x === 'en')) values.push('mixed')
    addInFilter(where, params, 'r.language', [...new Set(values)])
  }

  const tags = csv(v.tags)
  if (tags.length) {
    // 命中任意一个标签即可（OR 语义）。json_valid 防止历史脏数据让整次查询报错。
    where.push(
      `EXISTS (
         SELECT 1 FROM json_each(CASE WHEN json_valid(r.tags) THEN r.tags ELSE '[]' END)
          WHERE json_each.value IN (${tags.map(() => '?').join(',')})
       )`,
    )
    params.push(...tags)
  }
  if (v.keywordId !== undefined) {
    where.push(`r.run_id IN (SELECT id FROM search_runs WHERE keyword_id = ?)`)
    params.push(v.keywordId)
  }
  if (v.runId !== undefined) {
    where.push(`r.run_id = ?`)
    params.push(v.runId)
  }
  if (v.from !== undefined) {
    where.push(`COALESCE(r.published_at, r.created_at) >= ?`)
    params.push(v.from)
  }
  if (v.to !== undefined) {
    where.push(`COALESCE(r.published_at, r.created_at) <= ?`)
    params.push(v.to)
  }
  if (v.isNew !== undefined) {
    where.push(`r.is_new = ?`)
    params.push(v.isNew === 'true' ? 1 : 0)
  }

  let join = ''
  const text = buildTextSearch(v.q)
  if (text?.kind === 'fts') {
    join = `JOIN results_fts f ON f.rowid = r.id`
    where.push(`results_fts MATCH ?`)
    params.push(text.query)
  } else if (text?.kind === 'like') {
    for (const term of text.terms) {
      where.push(`(r.title LIKE ? ESCAPE '\\' OR COALESCE(r.snippet, '') LIKE ? ESCAPE '\\')`)
      const pattern = `%${escapeLike(term)}%`
      params.push(pattern, pattern)
    }
  }

  const cursor = decodeCursor(v.cursor)
  const cursorWhere: string[] = []
  const cursorParams: unknown[] = []
  if (cursor) {
    const cmp = cursorPredicate(v.sort)
    cursorWhere.push(cmp.sql)
    cursorParams.push(...cmp.params(cursor))
  }

  const baseWhere = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const pageWhere = cursorWhere.length ? `WHERE ${cursorWhere.join(' AND ')}` : ''
  const query =
    v.dedupe === 'true'
      ? `WITH filtered AS (
           SELECT r.*,
                  ROW_NUMBER() OVER (PARTITION BY r.url_hash ORDER BY ${SORTS[v.sort]}) AS _url_rank
             FROM results r ${join} ${baseWhere}
         ), picked AS (
           SELECT * FROM filtered WHERE _url_rank = 1
         )
         SELECT r.* FROM picked r ${pageWhere}
         ORDER BY ${SORTS[v.sort]} LIMIT ?`
      : `SELECT r.* FROM results r ${join} ${baseWhere}
         ${cursorWhere.length ? `${where.length ? 'AND' : 'WHERE'} ${cursorWhere.join(' AND ')}` : ''}
         ORDER BY ${SORTS[v.sort]} LIMIT ?`

  const rows = sql<ResultRow>(query).all(...params, ...cursorParams, v.limit + 1)
  const hasMore = rows.length > v.limit
  const page = hasMore ? rows.slice(0, v.limit) : rows
  const last = page[page.length - 1]

  return {
    items: page.map(toResultDto),
    nextCursor: hasMore && last ? encodeCursor(sortValue(last, v.sort), last.id) : null,
  }
}

function csv(value: string | undefined): string[] {
  return value
    ? [...new Set(value.split(',').map((x) => x.trim()).filter(Boolean))]
    : []
}

function addInFilter(where: string[], params: unknown[], column: string, values: string[]): void {
  if (!values.length) return
  where.push(`${column} IN (${values.map(() => '?').join(',')})`)
  params.push(...values)
}

type TextSearch = { kind: 'fts'; query: string } | { kind: 'like'; terms: string[] }

/**
 * FTS5 的 trigram tokenizer 无法检索少于 3 个字符的 token；用户输入也不能原样
 * 交给 MATCH（引号、OR、减号都带语法含义）。长词逐项加引号走 FTS，含短词则
 * 退回 LIKE AND，保证「AI」「大 模型」这类常见查询也能命中且不会抛语法错误。
 */
function buildTextSearch(raw: string | undefined): TextSearch | null {
  const normalized = toHalfWidth(raw ?? '')
    // 引号、布尔词等是 MATCH 语法，但在搜索框里应当按普通文本处理。
    .replace(/["'“”‘’()]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  if (!normalized) return null
  const terms = normalized.split(' ').filter((term) => term && !/^(AND|OR|NOT)$/i.test(term))
  if (!terms.length) return null
  if (terms.some((term) => [...term].length < 3)) return { kind: 'like', terms }
  return {
    kind: 'fts',
    query: terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' AND '),
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}
