import { config } from '../config.js'
import { sql, tx, now } from '../db/index.js'
import { circuit } from '../http/circuit.js'
import { rateLimiter } from '../http/rateLimiter.js'
import { resolveProviders } from '../providers/index.js'
import type { RawResult, SearchProvider } from '../providers/types.js'
import { normalizeKeyword, hashUrl } from '../lib/text.js'
import { dedupe, rank, type RankedResult } from './rank.js'

export type Trigger = 'live' | 'scheduled' | 'manual' | 'trending'

export interface SourceStat {
  sourceId: string
  status: 'ok' | 'cached' | 'stale' | 'rate_limited' | 'circuit_open' | 'error' | 'timeout'
  count: number
  ms: number
  error?: string
}

export interface SearchOutcome {
  runId: number
  results: RankedResult[]
  stats: SourceStat[]
  newCount: number
}

export interface SearchArgs {
  q: string
  trigger: Trigger
  providerIds?: string[] | null
  keywordId?: number | null
  signal?: AbortSignal
  /** 每个源结果到达时回调，用于 WS 分阶段推送 */
  onPartial?: (sourceId: string, results: RawResult[], stat: SourceStat) => void
}

function cacheTtl(p: SearchProvider): number {
  return p.kind === 'api' ? config.cacheTtlApiMs : config.cacheTtlScrapeMs
}

function readCache(keywordNorm: string, sourceId: string): { fresh: boolean; data: RawResult[] } | null {
  const row = sql<{ payload: string; expires_at: number }>(
    `SELECT payload, expires_at FROM cache WHERE keyword_norm = ? AND source_id = ?`,
  ).get(keywordNorm, sourceId)
  if (!row) return null
  try {
    return { fresh: row.expires_at > now(), data: JSON.parse(row.payload) as RawResult[] }
  } catch {
    return null
  }
}

function writeCache(keywordNorm: string, sourceId: string, data: RawResult[], ttl: number): void {
  sql(
    `INSERT INTO cache (keyword_norm, source_id, payload, created_at, expires_at) VALUES (?,?,?,?,?)
     ON CONFLICT(keyword_norm, source_id) DO UPDATE SET payload=excluded.payload,
       created_at=excluded.created_at, expires_at=excluded.expires_at`,
  ).run(keywordNorm, sourceId, JSON.stringify(data), now(), now() + ttl)
}

/**
 * 单源抓取，串起缓存 → 熔断 → 限流 → 抓取 → 回写。
 * 任何一步失败都降级而不抛出：一个源挂掉不能影响整次查询。
 */
async function fetchOne(
  p: SearchProvider,
  q: string,
  keywordNorm: string,
  signal?: AbortSignal,
): Promise<{ results: RawResult[]; stat: SourceStat }> {
  const t0 = Date.now()
  const stat = (status: SourceStat['status'], count: number, error?: string): SourceStat => ({
    sourceId: p.id,
    status,
    count,
    ms: Date.now() - t0,
    error,
  })

  const cached = readCache(keywordNorm, p.id)
  if (cached?.fresh) return { results: cached.data, stat: stat('cached', cached.data.length) }

  // 熔断中：有旧缓存就用旧的，没有就空手而归
  if (circuit.isOpen(p.id)) {
    return cached
      ? { results: cached.data, stat: stat('stale', cached.data.length, '熔断中，返回过期缓存') }
      : { results: [], stat: stat('circuit_open', 0, '该源处于熔断状态') }
  }

  // 配额耗尽：不排队，直接降级
  if (!rateLimiter.tryAcquire(p.id)) {
    return cached
      ? { results: cached.data, stat: stat('stale', cached.data.length, '配额已满，返回过期缓存') }
      : { results: [], stat: stat('rate_limited', 0, '本分钟配额已用尽') }
  }

  try {
    const results = await p.search(q, { signal, timeoutMs: p.timeoutMs })
    circuit.recordSuccess(p.id, results.length)
    writeCache(keywordNorm, p.id, results, cacheTtl(p))
    return { results, stat: stat('ok', results.length) }
  } catch (e) {
    circuit.recordFailure(p.id, e)
    const msg = e instanceof Error ? e.message : String(e)
    const status: SourceStat['status'] = /abort|timeout/i.test(msg) ? 'timeout' : 'error'
    // 抓取失败时过期缓存也比空白强
    return cached
      ? { results: cached.data, stat: stat('stale', cached.data.length, msg) }
      : { results: [], stat: stat(status, 0, msg) }
  }
}

/**
 * 一次完整的 fan-out。
 *
 * 三个触发入口（实时查询 / 定时抓取 / trending）全部走这里，
 * 区别只在 trigger 字段和是否带 keywordId。
 */
export async function runSearch(args: SearchArgs): Promise<SearchOutcome> {
  const { q, trigger, providerIds, keywordId = null, signal, onPartial } = args
  const keywordNorm = normalizeKeyword(q)
  const chosen = resolveProviders(providerIds)

  const queryId = trigger === 'live' ? recordQuery(keywordNorm) : null
  const runId = sql(
    `INSERT INTO search_runs (query_id, keyword_id, keyword_text, trigger, started_at, status)
     VALUES (?,?,?,?,?, 'running')`,
  ).run(queryId, keywordId, q, trigger, now()).lastInsertRowid

  const stats: SourceStat[] = []
  const collected: RawResult[] = []

  /**
   * 全局截止闸。到点未返回的源直接放弃并 abort，避免一个慢源
   * （arXiv 实测 30s+）把整次查询拖成一分钟。已返回的源不受影响。
   */
  const deadlineCtrl = new AbortController()
  const deadlineTimer = setTimeout(() => deadlineCtrl.abort(), config.fanoutDeadlineMs)
  const combined = AbortSignal.any(
    signal ? [signal, deadlineCtrl.signal] : [deadlineCtrl.signal],
  )

  // 并发派发；每个源各自超时，先到先推。
  // 注意发给上游的是 keywordNorm 而非用户原文：用户可能输入全角「Ｓｏｒａ」，
  // 原样透传会让上游搜不到东西。原文只用于展示与 keyword_text 快照。
  try {
    await Promise.all(
      chosen.map(async (p) => {
        const { results, stat } = await fetchOne(p, keywordNorm, keywordNorm, combined)
        stats.push(stat)
        collected.push(...results)
        onPartial?.(p.id, results, stat)
      }),
    )
  } finally {
    clearTimeout(deadlineTimer)
  }

  const ranked = rank(dedupe(collected), q)

  // 增量判定：只有定时/手动触发的关键词才需要区分「新增」
  const newCount = keywordId ? markNew(keywordId, ranked) : 0

  persist(runId, ranked)

  const anyOk = stats.some((s) => s.status === 'ok' || s.status === 'cached')
  sql(`UPDATE search_runs SET finished_at = ?, status = ?, stats = ? WHERE id = ?`).run(
    now(),
    anyOk ? (stats.every((s) => s.status === 'ok' || s.status === 'cached') ? 'done' : 'partial') : 'failed',
    JSON.stringify(stats),
    runId,
  )

  if (keywordId) {
    sql(`UPDATE keywords SET last_run_at = ? WHERE id = ?`).run(now(), keywordId)
  }

  return { runId, results: ranked, stats, newCount }
}

function recordQuery(keywordNorm: string): number {
  return tx(() => {
    sql(
      `INSERT INTO queries (user_id, keyword_norm, created_at, hit_count) VALUES (NULL, ?, ?, 1)
       ON CONFLICT(user_id, keyword_norm) DO UPDATE SET hit_count = hit_count + 1`,
    ).run(keywordNorm, now())
    const row = sql<{ id: number }>(
      `SELECT id FROM queries WHERE keyword_norm = ? AND user_id IS NULL`,
    ).get(keywordNorm)
    return row!.id
  })
}

/**
 * 增量判定。定时抓取的价值是「有什么新的」，不是每轮重推全量。
 * 未见过的 url_hash 标记 is_new 并记账。
 */
function markNew(keywordId: number, items: RankedResult[]): number {
  let count = 0
  tx(() => {
    const seen = sql<{ url_hash: string }>(
      `SELECT url_hash FROM keyword_seen WHERE keyword_id = ?`,
    ).all(keywordId)
    const seenSet = new Set(seen.map((s) => s.url_hash))
    const insert = sql(
      `INSERT INTO keyword_seen (keyword_id, url_hash, first_seen_at) VALUES (?,?,?)
       ON CONFLICT(keyword_id, url_hash) DO NOTHING`,
    )
    for (const it of items) {
      if (!seenSet.has(it.urlHash)) {
        ;(it as RankedResult & { isNew?: boolean }).isNew = true
        insert.run(keywordId, it.urlHash, now())
        count++
      }
    }
  })
  return count
}

function persist(runId: number, items: RankedResult[]): void {
  const stmt = sql(
    `INSERT INTO results (run_id, source_id, title, url, url_hash, snippet, author, published_at,
       metrics, dedup_group, cross_refs, is_new, ai_status, relevance, credibility,
       credibility_reasons, base_score, score, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?,?,?,?,?,?)`,
  )
  tx(() => {
    for (const it of items) {
      stmt.run(
        runId,
        it.sourceId,
        it.title,
        it.url,
        it.urlHash,
        it.snippet ?? null,
        it.author ?? null,
        it.publishedAt ?? null,
        it.metrics ? JSON.stringify(it.metrics) : null,
        it.dedupGroup,
        it.crossRefs,
        (it as RankedResult & { isNew?: boolean }).isNew ? 1 : 0,
        it.relevance,
        it.credibility,
        JSON.stringify(it.credibilityReasons),
        it.baseScore,
        it.baseScore, // M1 无 AI，score 先等于 baseScore；M2 由 AI 覆写
        now(),
      )
    }
  })
}

export { hashUrl }
