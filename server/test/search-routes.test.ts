import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Hono } from 'hono'

import { ensureSchema, now, sql } from '../src/db/index.js'
import { searchRoutes } from '../src/routes/search.js'

ensureSchema()

const app = new Hono().route('/api', searchRoutes)
const marker = `m3-${process.pid}-${Date.now()}`
let runId = 0

interface Seed {
  title: string
  url: string
  hash: string
  source?: string
  snippet?: string
  publishedAt?: number | null
  createdAt?: number
  score?: number
  relevance?: number | null
  importance?: 'critical' | 'high' | 'medium' | 'low' | null
  credibility?: 'high' | 'medium' | 'low' | null
  tags?: string[]
  crossRefs?: number
  isNew?: boolean
  language?: 'zh' | 'en' | 'mixed'
  heatScore?: number
}

function seedResult(s: Seed): number {
  return sql(
    `INSERT INTO results (
       run_id, source_id, title, url, url_hash, snippet, published_at, metrics,
       cross_refs, is_new, ai_status, relevance, importance, credibility,
       credibility_reasons, tags, language, heat_score, base_score, score, created_at
     ) VALUES (?,?,?,?,?,?,?,NULL,?,?, 'done',?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    runId,
    s.source ?? 'bing',
    s.title,
    s.url,
    `${marker}-${s.hash}`,
    s.snippet ?? null,
    s.publishedAt ?? null,
    s.crossRefs ?? 1,
    s.isNew ? 1 : 0,
    s.relevance ?? null,
    s.importance ?? null,
    s.credibility ?? 'medium',
    JSON.stringify(['测试依据']),
    JSON.stringify(s.tags ?? []),
    s.language ?? 'mixed',
    s.heatScore ?? 0.5,
    s.score ?? 0.5,
    s.score ?? 0.5,
    s.createdAt ?? now(),
  ).lastInsertRowid
}

async function get<T>(path: string): Promise<T> {
  const res = await app.request(path)
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return (await res.json()) as T
}

beforeAll(() => {
  runId = sql(
    `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
     VALUES (?,?, 'live',?, 'done')`,
  ).run(marker, marker, now()).lastInsertRowid

  seedResult({
    title: `${marker} 大模型推理突破`,
    snippet: 'AI 芯片的新进展',
    url: `https://example.com/${marker}/best`,
    hash: 'same-url',
    source: 'arxiv',
    score: 0.95,
    relevance: 95,
    importance: 'critical',
    credibility: 'high',
    tags: ['模型', '芯片'],
    crossRefs: 3,
    isNew: true,
    language: 'zh',
    heatScore: 0.2,
    publishedAt: 5_000,
    createdAt: 5_100,
  })
  // 同一个稳定 URL 在另一次抓取中的旧副本：站内搜索应折叠。
  seedResult({
    title: `${marker} 大模型推理突破（旧）`,
    url: `https://example.com/${marker}/best?copy=1`,
    hash: 'same-url',
    source: 'bing',
    score: 0.4,
    relevance: 40,
    importance: 'low',
    credibility: 'low',
    tags: ['模型'],
    language: 'zh',
    heatScore: 0.9,
    publishedAt: 1_000,
    createdAt: 1_100,
  })
  seedResult({
    title: `${marker} AI 工具发布`,
    url: `https://example.com/${marker}/ai`,
    hash: 'ai',
    source: 'juejin',
    score: 0.8,
    relevance: 80,
    importance: 'high',
    credibility: 'medium',
    tags: ['工具'],
    crossRefs: 2,
    language: 'zh',
    heatScore: 1,
    // 无 published_at：只能展示收录时间，不能在“按发布时间”里冒充最新。
    publishedAt: null,
    createdAt: 4_000,
  })
  seedResult({
    title: `${marker} Rust 教程`,
    url: `https://example.com/${marker}/rust`,
    hash: 'rust',
    source: 'hackernews',
    score: 0.2,
    relevance: null,
    importance: null,
    credibility: 'medium',
    tags: [],
    language: 'en',
    heatScore: 0.7,
    publishedAt: 3_000,
    createdAt: 3_100,
  })
})

afterAll(() => {
  sql(`DELETE FROM search_runs WHERE id = ?`).run(runId)
})

describe('M3 站内全文检索', () => {
  it('中文 trigram 检索并折叠跨 run 重复 URL', async () => {
    const page = await get<{ items: { title: string }[]; nextCursor: string | null }>(
      `/api/results?q=${encodeURIComponent(`${marker} 大模型`)}&dedupe=true&limit=20`,
    )
    expect(page.items).toHaveLength(1)
    expect(page.items[0]!.title).toContain('推理突破')
  })

  it('少于三个字符的查询回退 LIKE，AI 仍可命中', async () => {
    const page = await get<{ items: { title: string }[] }>(
      `/api/search?mode=local&q=AI&limit=20`,
    )
    expect(page.items.some((x) => x.title.includes(`${marker} AI`))).toBe(true)
  })

  it('MATCH 特殊词被当作文本而不是运算符，不产生 500', async () => {
    const page = await get<{ items: unknown[] }>(
      `/api/results?q=${encodeURIComponent(`${marker} OR 大模型`)}&dedupe=true`,
    )
    expect(page.items).toHaveLength(1)
  })
})

describe('M3 多维筛选与游标分页', () => {
  it('来源、重要性、可信度、标签、语言与新增状态可组合', async () => {
    const qs = new URLSearchParams({
      q: marker,
      sources: 'arxiv,bing',
      importance: 'critical',
      credibility: 'high',
      tags: '芯片',
      language: 'zh',
      isNew: 'true',
      dedupe: 'true',
    })
    const page = await get<{ items: { sourceId: string; importance: string }[] }>(
      `/api/results?${qs}`,
    )
    expect(page.items).toEqual([
      expect.objectContaining({ sourceId: 'arxiv', importance: 'critical' }),
    ])
  })

  it('time 排序把真实发布时间置前，无发布时间的记录置底且翻页不重不漏', async () => {
    const first = await get<{ items: { id: number; title: string }[]; nextCursor: string | null }>(
      `/api/results?q=${encodeURIComponent(marker)}&sort=time&dedupe=true&limit=2`,
    )
    expect(first.nextCursor).not.toBeNull()
    const second = await get<{ items: { id: number; title: string }[]; nextCursor: string | null }>(
      `/api/results?q=${encodeURIComponent(marker)}&sort=time&dedupe=true&limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
    )
    const all = [...first.items, ...second.items]
    expect(new Set(all.map((x) => x.id)).size).toBe(3)
    expect(all.map((x) => x.title)).toEqual([
      expect.stringContaining('大模型推理突破'),
      expect.stringContaining('Rust 教程'),
      expect.stringContaining('AI 工具发布'),
    ])
  })

  it('时间筛选只认真实发布时间，不把 created_at 当成文章发布时间', async () => {
    const page = await get<{ items: { title: string }[] }>(
      `/api/results?q=${encodeURIComponent(marker)}&from=3500&dedupe=true&limit=20`,
    )
    expect(page.items.map((x) => x.title)).toEqual([expect.stringContaining('大模型推理突破')])
  })

  it('heat 使用归一互动热度而非交叉印证数', async () => {
    const page = await get<{ items: { title: string; heatScore: number; crossRefs: number }[] }>(
      `/api/results?q=${encodeURIComponent(marker)}&sort=heat&dedupe=true&limit=20`,
    )
    expect(page.items[0]).toMatchObject({ heatScore: 1, crossRefs: 2 })
    expect(page.items[0]!.title).toContain('AI 工具发布')
  })
})
