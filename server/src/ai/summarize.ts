import type { ModelParams } from './client.js'

import { config } from '../config.js'
import { sql, now } from '../db/index.js'
import { providerMap } from '../providers/index.js'
import { callModelStream, callJson } from './client.js'
import { SUMMARY_SYSTEM } from './prompts.js'
import { SUMMARY_SCHEMA, summarySchema, type SummaryPayload } from './schemas.js'

/** 摘要的输入条目，取重排后的 top N */
export interface SummaryCandidate {
  idx: number
  sourceId: string
  title: string
  snippet: string | null
  publishedAt: number | null
  importance: string | null
  crossRefs: number
}

export function loadSummaryCandidates(
  runId: number,
  limit = config.ai.summaryTopN,
): SummaryCandidate[] {
  const rows = sql<{
    source_id: string
    title: string
    snippet: string | null
    published_at: number | null
    importance: string | null
    cross_refs: number
  }>(
    `SELECT source_id, title, snippet, published_at, importance, cross_refs
       FROM results WHERE run_id = ? ORDER BY score DESC, id DESC LIMIT ?`,
  ).all(runId, limit)

  return rows.map((r, i) => ({
    idx: i,
    sourceId: r.source_id,
    title: r.title,
    snippet: r.snippet,
    publishedAt: r.published_at,
    importance: r.importance,
    crossRefs: r.cross_refs,
  }))
}

export function renderSummaryInput(query: string, items: SummaryCandidate[]): string {
  const lines = items.map((c) => {
    const meta = [
      providerMap.get(c.sourceId)?.name ?? c.sourceId,
      c.publishedAt ? new Date(c.publishedAt).toISOString().slice(0, 10) : '时间未知',
      c.importance ? `重要性 ${c.importance}` : '',
      c.crossRefs > 1 ? `${c.crossRefs} 源印证` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const snippet = (c.snippet ?? '').replace(/\s+/g, ' ').slice(0, 200)
    return `[${c.idx}] ${c.title}\n    ${meta}${snippet ? `\n    ${snippet}` : ''}`
  })
  return `查询词：${query}\n以下是按综合分排序的 ${items.length} 条结果：\n\n${lines.join('\n\n')}`
}

export function buildSummaryParams(
  query: string,
  items: SummaryCandidate[],
): ModelParams {
  return {
    model: config.ai.summaryModel,
    max_tokens: 8_192,
    system: SUMMARY_SYSTEM,
    messages: [{ role: 'user', content: renderSummaryInput(query, items) }],
    schema: SUMMARY_SCHEMA,
    reasoning_effort: (config.ai.reasoningEffort as 'low' | 'medium' | 'high') || undefined,
  }
}

const ESCAPES: Record<string, string> = {
  n: '\n',
  t: '\t',
  r: '\r',
  b: '\b',
  f: '\f',
  '"': '"',
  '\\': '\\',
  '/': '/',
}

/**
 * 从**还没写完**的 JSON 里抽出 overview 已生成的部分。
 *
 * structured output 流式返回的是 JSON 文本，直接把这些片段推给前端，
 * 前端就得自己面对 `{"overview":"OpenAI 于` 这种半截字符串。
 * 所以解码放在服务端：schema 里 overview 被刻意排在第一个字段，
 * 它先生成完，用户在整个 JSON 生成完之前就能看到正文逐字出现。
 *
 * 三个必须处理的截断点：转义序列被切在中间、\u 四位码点没写全、字符串还没闭合。
 * 三种情况都是「先不吐这部分，等下一个 chunk」，而不是吐出半个转义符。
 */
export function extractOverview(buf: string): string {
  const key = buf.indexOf('"overview"')
  if (key < 0) return ''
  const colon = buf.indexOf(':', key + '"overview"'.length)
  if (colon < 0) return ''

  let i = colon + 1
  while (i < buf.length && /\s/.test(buf[i]!)) i++
  if (buf[i] !== '"') return ''
  i++

  let out = ''
  while (i < buf.length) {
    const c = buf[i]!
    if (c === '"') break // 字符串闭合，overview 完整了
    if (c !== '\\') {
      out += c
      i++
      continue
    }
    const esc = buf[i + 1]
    if (esc === undefined) break // 反斜杠后面还没来，等下一个 chunk
    if (esc === 'u') {
      if (i + 6 > buf.length) break // 四位码点没写全
      const code = parseInt(buf.slice(i + 2, i + 6), 16)
      if (Number.isNaN(code)) break
      out += String.fromCharCode(code)
      i += 6
      continue
    }
    out += ESCAPES[esc] ?? esc
    i += 2
  }
  return out
}

export interface SummaryResult {
  payload: SummaryPayload
  model: string
  tokens: number
}

/**
 * 流式摘要。onDelta 只吐 overview 的增量文本，结构化的其余部分等结束后一次性给。
 *
 * 用 stream 而不是 create 的唯一理由是体验：摘要要 10-20 秒才写完，
 * 干等一片空白和逐字出现是两个产品。
 */
export async function summarizeStream(
  query: string,
  items: SummaryCandidate[],
  opts: { onDelta?: (delta: string) => void; signal?: AbortSignal } = {},
): Promise<SummaryResult> {
  const params = buildSummaryParams(query, items)

  let emitted = ''
  const result = await callModelStream(params, {
    signal: opts.signal,
    // onText 收到累计全文 —— 增量 overview 的抽取逻辑在这里，client 层不做
    onText: (full) => {
      if (!opts.onDelta) return
      const extracted = extractOverview(full)
      // 正常情况下 extracted 只会在尾部增长；万一不是（模型改写、解析回退），
      // 就整段重发一次，宁可前端闪一下也不要吐出错位的增量。
      if (extracted.startsWith(emitted)) {
        const delta = extracted.slice(emitted.length)
        if (delta) opts.onDelta(delta)
      } else if (extracted) {
        opts.onDelta(extracted)
      }
      emitted = extracted
    },
  })

  let payload: SummaryPayload
  try {
    payload = parseSummary(result.text)
  } catch (e) {
    // json_object 模式下模型偶尔返回错误形状；用纠错重试一次。
    // 前端 summary:done 会用最终 overview 覆盖流式阶段的片段，自愈无副作用。
    console.warn(`[ai] 流式摘要解析失败，尝试纠错重试：${e instanceof Error ? e.message : String(e)}`)
    // callJson 默认 attempts=2：首次用原始 params，失败后自动附上纠错提示重试
    payload = await callJson<SummaryPayload>(params, parseSummary, { signal: opts.signal })
  }

  return {
    payload,
    model: params.model,
    tokens: result.usage.input + result.usage.output + result.usage.cacheWrite + result.usage.cacheRead,
  }
}

export function parseSummary(text: string): SummaryPayload {
  const parsed = summarySchema.safeParse(JSON.parse(text))
  if (!parsed.success) throw new Error(`摘要不符合 schema：${parsed.error.issues[0]?.message}`)
  return parsed.data
}

export function saveSummary(runId: number, r: SummaryResult): void {
  sql(
    `INSERT INTO summaries (run_id, overview, themes, timeline, related_queries, model, tokens, created_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(run_id) DO UPDATE SET overview=excluded.overview, themes=excluded.themes,
       timeline=excluded.timeline, related_queries=excluded.related_queries,
       model=excluded.model, tokens=excluded.tokens, created_at=excluded.created_at`,
  ).run(
    runId,
    r.payload.overview,
    JSON.stringify(r.payload.themes),
    JSON.stringify(r.payload.timeline),
    JSON.stringify(r.payload.relatedQueries),
    r.model,
    r.tokens,
    now(),
  )
}

export interface StoredSummary extends SummaryPayload {
  runId: number
  model: string | null
  createdAt: number
}

function rowToSummary(r: {
  run_id: number
  overview: string | null
  themes: string | null
  timeline: string | null
  related_queries: string | null
  model: string | null
  created_at: number
}): StoredSummary | null {
  const parsed = summarySchema.safeParse({
    overview: r.overview ?? '',
    themes: r.themes ? JSON.parse(r.themes) : [],
    timeline: r.timeline ? JSON.parse(r.timeline) : [],
    relatedQueries: r.related_queries ? JSON.parse(r.related_queries) : [],
  })
  if (!parsed.success) return null
  return { ...parsed.data, runId: r.run_id, model: r.model, createdAt: r.created_at }
}

export function loadSummary(runId: number): StoredSummary | null {
  const row = sql<Parameters<typeof rowToSummary>[0]>(
    `SELECT run_id, overview, themes, timeline, related_queries, model, created_at
       FROM summaries WHERE run_id = ?`,
  ).get(runId)
  return row ? rowToSummary(row) : null
}

/**
 * 同关键词 TTL 内的摘要直接复用。
 * 摘要是三次调用里最贵的一次（输出 token 多），30 分钟内重复搜同一个词
 * 再付一次钱毫无意义 —— 那半小时里的新增内容也撑不起一份新摘要。
 */
export function reuseSummary(keywordNorm: string, excludeRunId: number): StoredSummary | null {
  if (!keywordNorm || config.ai.reuseTtlMs <= 0) return null
  const row = sql<Parameters<typeof rowToSummary>[0]>(
    `SELECT m.run_id, m.overview, m.themes, m.timeline, m.related_queries, m.model, m.created_at
       FROM summaries m JOIN search_runs s ON s.id = m.run_id
      WHERE s.keyword_norm = ? AND m.run_id <> ? AND m.created_at >= ?
      ORDER BY m.created_at DESC LIMIT 1`,
  ).get(keywordNorm, excludeRunId, now() - config.ai.reuseTtlMs)
  return row ? rowToSummary(row) : null
}
