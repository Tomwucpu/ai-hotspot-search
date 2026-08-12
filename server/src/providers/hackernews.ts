import { fetchText } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

interface AlgoliaHit {
  objectID: string
  title?: string
  story_title?: string
  url?: string
  story_url?: string
  author?: string
  points?: number
  num_comments?: number
  created_at_i?: number
  _highlightResult?: unknown
}

export const parseHackerNews: Parser = (body) => {
  const data = JSON.parse(body) as { hits?: AlgoliaHit[] }
  const hits = data.hits ?? []
  const out: RawResult[] = []

  for (const h of hits) {
    const title = h.title ?? h.story_title
    if (!title) continue
    // 无外链的 Ask HN / 讨论帖回落到 HN 讨论页本身
    const url = h.url ?? h.story_url ?? `https://news.ycombinator.com/item?id=${h.objectID}`
    out.push({
      title: stripHtml(title),
      url,
      author: h.author,
      publishedAt: h.created_at_i ? h.created_at_i * 1000 : undefined,
      metrics: { points: h.points ?? 0, comments: h.num_comments ?? 0 },
      sourceId: 'hackernews',
    })
  }
  return out
}

export const hackernews: SearchProvider = {
  id: 'hackernews',
  name: 'Hacker News',
  kind: 'api',
  authority: 0.7,
  language: 'en',
  timeoutMs: 8_000,

  async search(q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const limit = opts.limit ?? 20
    const url =
      `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}` +
      `&tags=story&hitsPerPage=${limit}`
    const res = await fetchText(url, {
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      signal: opts.signal,
    })
    return parseHackerNews(res.body)
  },
}
