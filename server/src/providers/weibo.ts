import { fetchText } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

interface WeiboHotItem {
  word?: string
  note?: string
  word_scheme?: string
  num?: number
  realpos?: number
  rank?: number
  label_name?: string
  icon_desc?: string
  flag_desc?: string
}

export const parseWeiboHot: Parser = (body) => {
  const data = JSON.parse(body) as { ok?: number; data?: { realtime?: WeiboHotItem[] } }
  if (data.ok !== 1) throw new Error(`微博热搜返回 ok=${data.ok}`)
  const now = Date.now()
  const out: RawResult[] = []
  for (const item of data.data?.realtime ?? []) {
    const word = stripHtml(item.word ?? item.note ?? item.word_scheme ?? '').replace(/^#|#$/g, '')
    if (!word) continue
    const labels = [...new Set([item.label_name, item.icon_desc, item.flag_desc].filter(Boolean))].join(' · ')
    const rank = item.realpos ?? (item.rank !== undefined ? item.rank + 1 : undefined)
    out.push({
      title: word,
      url: `https://s.weibo.com/weibo?q=${encodeURIComponent(item.word_scheme ?? word)}`,
      snippet: [rank ? `热搜第 ${rank} 位` : '', labels].filter(Boolean).join(' · '),
      publishedAt: now,
      metrics: { views: Math.max(0, Number(item.num) || 0) },
      sourceId: 'weibo',
    })
  }
  return out
}

export const weibo: SearchProvider = {
  id: 'weibo',
  name: '微博热搜',
  kind: 'scraper',
  authority: 0.35,
  language: 'zh',
  capabilities: ['trending'],
  timeoutMs: 10_000,

  async search(_q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const res = await fetchText('https://weibo.com/ajax/side/hotSearch', {
      headers: {
        accept: 'application/json',
        referer: 'https://weibo.com/hot/search',
        'x-requested-with': 'XMLHttpRequest',
      },
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      retries: 0,
      jitterMs: [200, 700],
      signal: opts.signal,
    })
    return parseWeiboHot(res.body).slice(0, opts.limit ?? 50)
  },
}
