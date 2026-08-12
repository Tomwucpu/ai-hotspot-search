import { XMLParser } from 'fast-xml-parser'
import { fetchText } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

/**
 * arXiv —— 免费、无 key、无反爬，对「AI 热点」这个场景是最有价值的一手信源。
 *
 * 顶替原计划里的 X/Twitter：X 的免费路径依赖 Bing 的 site: 算子，而实测
 * Bing RSS 会剥离算子（见 bing.ts），DuckDuckGo/Mojeek 也都返回挑战页。
 *
 * 注意：export.arxiv.org 响应很慢（实测 30s+，偶发超时），超时给足并交给熔断。
 */
const parser = new XMLParser({ ignoreAttributes: false, trimValues: true, parseTagValue: false })

interface AtomEntry {
  id?: string
  title?: string
  summary?: string
  published?: string
  updated?: string
  author?: { name?: string } | { name?: string }[]
  link?: { '@_href'?: string; '@_rel'?: string; '@_type'?: string }[] | { '@_href'?: string }
}

function toArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return []
  return Array.isArray(v) ? v : [v]
}

export const parseArxiv: Parser = (body) => {
  const doc = parser.parse(body) as { feed?: { entry?: AtomEntry | AtomEntry[] } }
  const entries = toArray(doc.feed?.entry)

  const out: RawResult[] = []
  for (const e of entries) {
    if (!e.title) continue
    const links = toArray(e.link as { '@_href'?: string; '@_rel'?: string }[])
    const abs = links.find((l) => l['@_rel'] === 'alternate')?.['@_href'] ?? e.id
    if (!abs) continue

    const authors = toArray(e.author).map((a) => a?.name).filter(Boolean) as string[]
    const ts = e.published ? Date.parse(e.published) : NaN

    out.push({
      // arXiv 标题里带换行和多余空格，必须折叠，否则去重指纹算不准
      title: stripHtml(String(e.title)),
      url: String(abs),
      snippet: stripHtml(e.summary ? String(e.summary) : '').slice(0, 300),
      author: authors.slice(0, 3).join(', ') + (authors.length > 3 ? ' 等' : ''),
      publishedAt: Number.isFinite(ts) ? ts : undefined,
      sourceId: 'arxiv',
    })
  }
  return out
}

export const arxiv: SearchProvider = {
  id: 'arxiv',
  name: 'arXiv',
  kind: 'api',
  authority: 0.9, // 一手论文，权威度最高
  language: 'en',
  timeoutMs: 15_000,

  async search(q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const url =
      `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}` +
      `&start=0&max_results=${opts.limit ?? 15}&sortBy=submittedDate&sortOrder=descending`
    const res = await fetchText(url, {
      headers: { accept: 'application/atom+xml, application/xml, text/xml' },
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      signal: opts.signal,
      // 不重试：arXiv 单次就要 15-30s，重试会直接顶穿 fan-out 截止时间。
      // 失败交给熔断器和缓存兜底。
      retries: 0,
    })
    return parseArxiv(res.body)
  },
}
