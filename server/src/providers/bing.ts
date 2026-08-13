import { XMLParser } from 'fast-xml-parser'
import { fetchText } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

/**
 * Bing —— 走 `?format=rss`，不爬 HTML。
 *
 * 实测（2026-08）：普通 UA 直接请求 bing.com/search 的 HTML 会返回 CAPTCHA 页
 * （<div class="captcha">），先取 cookie 再请求也一样。而同一 URL 加 &format=rss
 * 稳定返回 200 的 RSS，含 title/link/description/pubDate，不触发人机验证。
 * 注意：pubDate 是 Bing 的索引/刷新时间，并非落地页的文章发布时间。静态官网、
 * 百科页面也会拿到当天时间，因此只能记作 discoveredAt，不能参与时效评分。
 *
 * 已实测的限制（决定了它能干什么、不能干什么）：
 *  1. 固定 10 条，`&first=11` 翻页参数被忽略，返回结果与第一页完全一致
 *  2. **所有查询算子被剥离** —— `site:reddit.com kubernetes` 会返回 kubernetes.io，
 *     引号精确匹配同样失效。故「用 site:x.com 抓 X/Twitter」这条降级路走不通。
 *  3. **必须显式指定 mkt/setlang**。不指定时默认落到 zh-TW 市场，中文查询会退化成
 *     单字匹配：搜「大模型」返回的是「大考中心」「大創」这类只含「大」的结果，
 *     相关性全为 0。加上 mkt=zh-CN&setlang=zh-Hans 后恢复正常。
 */
const parser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
  parseTagValue: false,
})

interface RssItem {
  title?: string
  link?: string
  description?: string
  pubDate?: string
}

function toArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return []
  return Array.isArray(v) ? v : [v]
}

export const parseBingRss: Parser = (body) => {
  const doc = parser.parse(body) as { rss?: { channel?: { item?: RssItem | RssItem[] } } }
  const items = toArray(doc.rss?.channel?.item)

  const out: RawResult[] = []
  for (const it of items) {
    if (!it.title || !it.link) continue
    // pubDate 是本地化的中文星期格式（如「週二, 11 8月 2026 05:33:00 GMT」），
    // Date 解析不了；只取末尾的 GMT 时间部分。
    const discoveredAt = parseRssDate(it.pubDate)
    out.push({
      title: stripHtml(String(it.title)),
      url: String(it.link),
      snippet: stripHtml(it.description ? String(it.description) : '').slice(0, 300),
      discoveredAt,
      sourceId: 'bing',
    })
  }
  return out
}

/** 兼容中文月份的 RSS 日期。解析失败返回 undefined，绝不返回 NaN。 */
export function parseRssDate(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const direct = Date.parse(raw)
  if (Number.isFinite(direct)) return direct

  // 「週二, 11 8月 2026 05:33:00 GMT」→ 抽出 日 / 月 / 年 / 时分秒
  const m = raw.match(/(\d{1,2})\s*(\d{1,2})月\s*(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/)
  if (m) {
    const [, d, mo, y, h, mi, s] = m
    const ts = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!)
    return Number.isFinite(ts) ? ts : undefined
  }
  return undefined
}

/** 含 CJK 字符即判为中文查询，决定用哪个 Bing 市场。 */
export function marketFor(q: string): { mkt: string; setlang: string } {
  return /[一-鿿぀-ヿ]/.test(q)
    ? { mkt: 'zh-CN', setlang: 'zh-Hans' }
    : { mkt: 'en-US', setlang: 'en' }
}

export const bing: SearchProvider = {
  id: 'bing',
  name: 'Bing',
  kind: 'scraper',
  authority: 0.4, // 聚合搜索结果，权威度取决于落地页而非 Bing 本身
  language: 'mixed',
  timeoutMs: 12_000,

  async search(q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const { mkt, setlang } = marketFor(q)
    const url =
      `https://www.bing.com/search?q=${encodeURIComponent(q)}&format=rss` +
      `&mkt=${mkt}&setlang=${setlang}`
    const res = await fetchText(url, {
      headers: { accept: 'application/rss+xml, application/xml, text/xml, */*' },
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      signal: opts.signal,
      jitterMs: [200, 800],
    })
    if (/<div class="captcha"|captcha_header/.test(res.body)) {
      throw new Error('Bing 返回人机验证页')
    }
    return parseBingRss(res.body)
  },
}
