import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'

import { ensureSchema, now, sql } from '../src/db/index.js'
import { runSearch } from '../src/pipeline/search.js'
import { resolveProviders, trendingProviders } from '../src/providers/index.js'
import { searchRoutes } from '../src/routes/search.js'
import { keywords } from '../src/services/keywords.js'

ensureSchema()

const app = new Hono().route('/api', searchRoutes)

describe('M5 provider 能力分层', () => {
  it('默认关键词搜索包含 B站/36氪，但不包含只支持 trending 的微博', () => {
    const ids = resolveProviders().map((provider) => provider.id)
    expect(ids).toEqual(expect.arrayContaining(['bilibili', '36kr']))
    expect(ids).not.toContain('weibo')
    expect(trendingProviders.map((provider) => provider.id)).toContain('weibo')
  })

  it('显式选择微博也不会把热搜榜误当关键词结果', () => {
    expect(resolveProviders(['weibo'])).toEqual([])
  })

  it('关键词服务接受新增搜索源', () => {
    const item = keywords.create({
      text: `m5-provider-${process.pid}-${Date.now()}`,
      enabled: false,
      intervalMinutes: 60,
      providers: ['bilibili', '36kr'],
      notify: true,
      note: null,
      tags: [],
    })
    expect(item.providers).toEqual(['bilibili', '36kr'])
    keywords.remove(item.id, true)
  })
})

describe('M5 /api/providers', () => {
  it('返回能力、超时与七个源的健康信息', async () => {
    const res = await app.request('/api/providers')
    expect(res.status).toBe(200)
    const body = await res.json() as { items: Array<{ id: string; capabilities: string[]; timeoutMs: number }> }
    expect(body.items).toHaveLength(7)
    expect(body.items.find((item) => item.id === 'weibo')).toMatchObject({
      capabilities: ['trending'],
      timeoutMs: 10_000,
    })
  })
})

describe('M5 /api/trending', () => {
  it('微博热搜可从缓存返回，不依赖单测网络', async () => {
    const { sql, now } = await import('../src/db/index.js')
    const item = {
      title: 'DeepSeek发布V4Pro正式版',
      url: 'https://s.weibo.com/weibo?q=DeepSeek',
      sourceId: 'weibo',
      metrics: { views: 189856 },
    }
    sql(
      `INSERT INTO cache (keyword_norm, source_id, payload, created_at, expires_at) VALUES (?,?,?,?,?)
       ON CONFLICT(keyword_norm, source_id) DO UPDATE SET payload=excluded.payload,
         created_at=excluded.created_at, expires_at=excluded.expires_at`,
    ).run('__trending__', 'weibo', JSON.stringify([item]), now(), now() + 60_000)

    const res = await app.request('/api/trending')
    expect(res.status).toBe(200)
    const body = await res.json() as { items: Array<{ title: string; sourceId: string }> }
    expect(body.items).toContainEqual(expect.objectContaining({ title: item.title, sourceId: 'weibo' }))
  })
})

describe('搜索结果质量闸门', () => {
  it('缓存中的 Bing 索引时间不冒充发布时间，并过滤只命中单字的噪声', async () => {
    const query = `胖东来许昌老店关闭周边商户发声-${process.pid}`
    const indexedAt = now() - 3 * 60 * 60_000
    const payload = [
      {
        title: '胖东来许昌老店关闭，周边商户发声',
        url: 'https://example.com/relevant',
        publishedAt: indexedAt,
        sourceId: 'bing',
      },
      {
        title: '胖的意思、拼音和笔顺',
        url: 'https://example.com/noise',
        publishedAt: indexedAt,
        sourceId: 'bing',
      },
    ]
    const cacheKey = `search:v2:${JSON.stringify([query, query])}`
    sql(
      `INSERT INTO cache (keyword_norm, source_id, payload, created_at, expires_at) VALUES (?,?,?,?,?)
       ON CONFLICT(keyword_norm, source_id) DO UPDATE SET payload=excluded.payload,
         created_at=excluded.created_at, expires_at=excluded.expires_at`,
    ).run(cacheKey, 'bing', JSON.stringify(payload), now(), now() + 60_000)

    const outcome = await runSearch({
      q: query,
      trigger: 'live',
      providerIds: ['bing'],
      expand: false,
    })

    expect(outcome.stats[0]).toMatchObject({ count: 1, filteredCount: 1 })
    expect(outcome.results).toHaveLength(1)
    expect(outcome.results[0]).toMatchObject({
      title: expect.stringContaining('胖东来'),
      discoveredAt: indexedAt,
    })
    expect(outcome.results[0]).not.toHaveProperty('publishedAt')

    const row = sql<{ published_at: number | null; discovered_at: number | null }>(
      `SELECT published_at, discovered_at FROM results WHERE run_id = ?`,
    ).get(outcome.runId)
    expect(row).toEqual({ published_at: null, discovered_at: indexedAt })
  })
})
