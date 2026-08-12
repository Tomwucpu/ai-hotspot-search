import { fetchText } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

interface JuejinItem {
  result_type?: number
  result_model?: {
    article_id?: string
    article_info?: {
      article_id?: string
      title?: string
      brief_content?: string
      ctime?: string
      view_count?: number
      digg_count?: number
      comment_count?: number
      collect_count?: number
    }
    author_user_info?: { user_name?: string }
  }
}

export const parseJuejin: Parser = (body) => {
  const data = JSON.parse(body) as { err_no?: number; err_msg?: string; data?: JuejinItem[] }
  if (data.err_no !== 0) throw new Error(`掘金返回 err_no=${data.err_no} ${data.err_msg ?? ''}`)

  const out: RawResult[] = []
  for (const item of data.data ?? []) {
    // result_type 2 = 文章；其余是沸点/用户/标签，这里只要文章
    if (item.result_type !== 2) continue
    const m = item.result_model
    const info = m?.article_info
    const id = info?.article_id ?? m?.article_id
    if (!info?.title || !id) continue

    // ctime 是「字符串形式的秒级时间戳」，直接当毫秒用会错到 1970 年
    const ctime = info.ctime ? Number(info.ctime) * 1000 : undefined

    out.push({
      title: stripHtml(info.title),
      url: `https://juejin.cn/post/${id}`,
      snippet: stripHtml(info.brief_content).slice(0, 300),
      author: m?.author_user_info?.user_name,
      publishedAt: ctime && Number.isFinite(ctime) ? ctime : undefined,
      metrics: {
        views: info.view_count ?? 0,
        likes: info.digg_count ?? 0,
        comments: info.comment_count ?? 0,
      },
      sourceId: 'juejin',
    })
  }
  return out
}

export const juejin: SearchProvider = {
  id: 'juejin',
  name: '掘金',
  kind: 'scraper', // 非公开接口，按爬虫策略保守对待
  authority: 0.5,
  language: 'zh',
  timeoutMs: 10_000,

  async search(q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const res = await fetchText('https://api.juejin.cn/search_api/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://juejin.cn',
        referer: `https://juejin.cn/search?query=${encodeURIComponent(q)}`,
      },
      body: JSON.stringify({
        key_word: q,
        id_type: 0,
        cursor: '0',
        limit: opts.limit ?? 20,
        search_type: 0,
      }),
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      signal: opts.signal,
    })
    return parseJuejin(res.body)
  },
}
