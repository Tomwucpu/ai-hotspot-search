import { fetchText } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null
}

function first(obj: JsonObject, keys: string[]): unknown {
  for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) return obj[key]
  return undefined
}

function text(obj: JsonObject, keys: string[]): string {
  const value = first(obj, keys)
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

function number(obj: JsonObject, keys: string[]): number {
  const value = Number(first(obj, keys))
  return Number.isFinite(value) ? value : 0
}

function collectCandidates(value: unknown, key = '', out: JsonObject[] = []): JsonObject[] {
  if (Array.isArray(value)) {
    if (/itemList|items|list|records|dataList|searchList/i.test(key)) {
      for (const item of value) if (object(item)) out.push(item as JsonObject)
    }
    for (const item of value) collectCandidates(item, key, out)
    return out
  }
  const obj = object(value)
  if (!obj) return out
  for (const [childKey, child] of Object.entries(obj)) collectCandidates(child, childKey, out)
  return out
}

function materialOf(candidate: JsonObject): JsonObject {
  for (const key of ['templateMaterial', 'material', 'itemMaterial', 'article', 'post']) {
    const nested = object(candidate[key])
    if (nested) return { ...candidate, ...nested }
  }
  return candidate
}

function publishedAt(obj: JsonObject): number | undefined {
  const raw = first(obj, [
    'publishTime',
    'publishedAt',
    'publishAt',
    'publish_time',
    'createdAt',
    'createTime',
    'created_at',
  ])
  if (typeof raw === 'number') {
    const ts = raw < 10_000_000_000 ? raw * 1000 : raw
    return Number.isFinite(ts) ? ts : undefined
  }
  if (typeof raw === 'string') {
    const numeric = Number(raw)
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 10_000_000_000 ? numeric * 1000 : numeric
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function articleUrl(obj: JsonObject): string {
  const direct = text(obj, ['url', 'articleUrl', 'itemUrl', 'webUrl', 'widgetUrl', 'targetUrl', 'route'])
  if (/^https?:\/\//.test(direct)) return direct
  const id = text(obj, ['itemId', 'articleId', 'id', 'entityId'])
  return id ? `https://36kr.com/p/${id}` : ''
}

/**
 * 36氪 gateway 响应在不同版本里把文章放在 itemList/templateMaterial 或嵌套 list；
 * 这里先递归收集候选，再按文章字段判定，避免一次字段改名就静默返回 0 条。
 */
export const parse36Kr: Parser = (body) => {
  const root = JSON.parse(body) as JsonObject
  const code = first(root, ['code', 'status'])
  if (typeof code === 'number' && code !== 0 && code !== 200) {
    throw new Error(`36氪返回 code=${code} ${text(root, ['message', 'msg'])}`)
  }

  const seen = new Set<string>()
  const out: RawResult[] = []
  for (const raw of collectCandidates(root)) {
    const item = materialOf(raw)
    const title = stripHtml(text(item, ['widgetTitle', 'title', 'articleTitle', 'itemTitle', 'name']))
    const url = articleUrl(item)
    if (!title || !url || seen.has(url)) continue
    seen.add(url)
    const authorObj = object(first(item, ['author', 'authorInfo', 'userInfo']))
    const author = text(item, ['authorName', 'userName']) || (authorObj ? text(authorObj, ['name', 'nickname', 'userName']) : '')
    out.push({
      title,
      url,
      snippet: stripHtml(
        text(item, ['summary', 'description', 'widgetContent', 'content', 'brief', 'subTitle']),
      ).slice(0, 300),
      author: author || undefined,
      publishedAt: publishedAt(item),
      metrics: {
        views: number(item, ['viewCount', 'readCount', 'statRead', 'pv']),
        comments: number(item, ['commentCount', 'commentNum', 'statComment']),
        likes: number(item, ['likeCount', 'praiseCount', 'statPraise', 'collectCount', 'statCollect']),
      },
      sourceId: '36kr',
    })
  }
  return out
}

export const kr36: SearchProvider = {
  id: '36kr',
  name: '36氪',
  kind: 'scraper',
  authority: 0.7,
  language: 'zh',
  timeoutMs: 12_000,

  async search(q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const res = await fetchText('https://gateway.36kr.com/api/mis/nav/search/resultbytype', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        origin: 'https://36kr.com',
        referer: `https://36kr.com/search/articles/${encodeURIComponent(q)}`,
      },
      body: JSON.stringify({
        partner_id: 'web',
        timestamp: Date.now(),
        param: {
          siteId: 1,
          platformId: 2,
          pageSize: Math.min(opts.limit ?? 20, 50),
          pageEvent: 0,
          pageCallback: '',
          searchType: 1,
          searchWord: q,
        },
      }),
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      retries: 0,
      jitterMs: [300, 1_000],
      signal: opts.signal,
    })
    return parse36Kr(res.body)
  },
}
