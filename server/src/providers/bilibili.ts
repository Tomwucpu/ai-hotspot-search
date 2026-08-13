import { createHash } from 'node:crypto'
import { fetchText, HttpError } from '../http/client.js'
import { stripHtml } from '../lib/text.js'
import type { Parser, RawResult, SearchOpts, SearchProvider } from './types.js'

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9,
  42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1,
  60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

interface WbiKeys {
  imgKey: string
  subKey: string
  expiresAt: number
}

let keyCache: WbiKeys | null = null
let anonymousCookie: { value: string; expiresAt: number } | null = null

function fileStem(url: string | undefined): string {
  if (!url) return ''
  const name = url.split('/').at(-1) ?? ''
  return name.split('.')[0] ?? ''
}

function mixinKey(imgKey: string, subKey: string): string {
  const raw = imgKey + subKey
  return MIXIN_KEY_ENC_TAB.map((index) => raw[index] ?? '').join('').slice(0, 32)
}

/** B站公开 WBI 签名。过滤 `!'()*` 是官方 Web 端算法的一部分。 */
export function signWbi(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
): URLSearchParams {
  const signed: Record<string, string | number> = {
    ...params,
    wts: params.wts ?? Math.floor(Date.now() / 1000),
  }
  const query = new URLSearchParams()
  for (const key of Object.keys(signed).sort()) {
    query.set(key, String(signed[key]!).replace(/[!'()*]/g, ''))
  }
  const wRid = createHash('md5').update(query.toString() + mixinKey(imgKey, subKey)).digest('hex')
  query.set('w_rid', wRid)
  return query
}

interface BilibiliVideo {
  type?: string
  title?: string
  arcurl?: string
  bvid?: string
  aid?: number
  description?: string
  author?: string
  mid?: number
  pubdate?: number
  senddate?: number
  play?: number | string
  video_review?: number | string
  favorites?: number | string
  like?: number | string
  tag?: string
}

function metric(value: number | string | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (!value) return 0
  const normalized = value.trim().toLowerCase()
  const n = Number.parseFloat(normalized)
  if (!Number.isFinite(n)) return 0
  if (normalized.endsWith('万')) return Math.round(n * 10_000)
  if (normalized.endsWith('亿')) return Math.round(n * 100_000_000)
  return Math.round(n)
}

export const parseBilibili: Parser = (body) => {
  const data = JSON.parse(body) as {
    code?: number
    message?: string
    data?: { result?: BilibiliVideo[]; v_voucher?: string }
  }
  if (data.code !== 0) throw new Error(`B站返回 code=${data.code} ${data.message ?? ''}`)
  if (data.data?.v_voucher && !data.data.result) {
    throw new Error('B站触发匿名风控验证（voucher），当前出口 IP 暂不可搜索')
  }

  const out: RawResult[] = []
  for (const item of data.data?.result ?? []) {
    if (item.type && item.type !== 'video') continue
    const title = stripHtml(item.title ?? '')
    const url = item.arcurl ?? (item.bvid ? `https://www.bilibili.com/video/${item.bvid}` : '')
    if (!title || !url) continue
    const ts = item.pubdate ?? item.senddate
    out.push({
      title,
      url,
      snippet: stripHtml(item.description ?? '').slice(0, 300),
      author: item.author ? stripHtml(item.author) : undefined,
      publishedAt: ts && Number.isFinite(ts) ? ts * 1000 : undefined,
      metrics: {
        views: metric(item.play),
        comments: metric(item.video_review),
        likes: metric(item.like),
      },
      sourceId: 'bilibili',
    })
  }
  return out
}

async function wbiKeys(signal?: AbortSignal): Promise<WbiKeys> {
  if (keyCache && keyCache.expiresAt > Date.now()) return keyCache
  const res = await fetchText('https://api.bilibili.com/x/web-interface/nav', {
    headers: { accept: 'application/json', referer: 'https://www.bilibili.com/' },
    timeoutMs: 8_000,
    retries: 0,
    signal,
  })
  const data = JSON.parse(res.body) as {
    data?: { wbi_img?: { img_url?: string; sub_url?: string } }
  }
  const imgKey = fileStem(data.data?.wbi_img?.img_url)
  const subKey = fileStem(data.data?.wbi_img?.sub_url)
  if (!imgKey || !subKey) throw new HttpError('B站 nav 未返回 WBI 密钥')
  keyCache = { imgKey, subKey, expiresAt: Date.now() + 6 * 60 * 60_000 }
  return keyCache
}

async function anonymousFingerprint(signal?: AbortSignal): Promise<string> {
  if (anonymousCookie && anonymousCookie.expiresAt > Date.now()) return anonymousCookie.value
  const res = await fetchText('https://api.bilibili.com/x/frontend/finger/spi', {
    headers: { accept: 'application/json', referer: 'https://www.bilibili.com/' },
    timeoutMs: 8_000,
    retries: 0,
    signal,
  })
  const data = JSON.parse(res.body) as { code?: number; data?: { b_3?: string; b_4?: string } }
  if (data.code !== 0 || !data.data?.b_3 || !data.data.b_4) {
    throw new HttpError('B站 fingerprint 未返回匿名 buvid')
  }
  const value = `buvid3=${data.data.b_3}; buvid4=${data.data.b_4}`
  anonymousCookie = { value, expiresAt: Date.now() + 24 * 60 * 60_000 }
  return value
}

export const bilibili: SearchProvider = {
  id: 'bilibili',
  name: 'B站',
  kind: 'scraper',
  authority: 0.45,
  language: 'zh',
  timeoutMs: 12_000,

  async search(q: string, opts: SearchOpts = {}): Promise<RawResult[]> {
    const [keys, cookie] = await Promise.all([wbiKeys(opts.signal), anonymousFingerprint(opts.signal)])
    const params = signWbi(
      {
        keyword: q,
        search_type: 'video',
        order: 'pubdate',
        page: 1,
        page_size: Math.min(opts.limit ?? 20, 50),
      },
      keys.imgKey,
      keys.subKey,
    )
    const res = await fetchText(
      `https://api.bilibili.com/x/web-interface/wbi/search/type?${params}`,
      {
        headers: {
          accept: 'application/json',
          origin: 'https://search.bilibili.com',
          referer: `https://search.bilibili.com/all?keyword=${encodeURIComponent(q)}`,
        },
        timeoutMs: opts.timeoutMs ?? this.timeoutMs,
        retries: 0,
        jitterMs: [300, 1_000],
        cookie,
        signal: opts.signal,
      },
    )
    return parseBilibili(res.body)
  },
}
