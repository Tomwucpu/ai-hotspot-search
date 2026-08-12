import { createHash } from 'node:crypto'

/**
 * 关键词规范化 —— keywords.text_norm 的唯一键（决策1）。
 * 「　Sora 」与「sora」必须视为同一个关键词。
 */
export function normalizeKeyword(input: string): string {
  return toHalfWidth(input).trim().toLowerCase().replace(/\s+/g, ' ')
}

/** 全角 → 半角。中文输入法下用户很容易打出全角空格和全角字母。 */
export function toHalfWidth(s: string): string {
  return s
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ')
}

/** 跟踪参数：保留会改变内容的 query，剥掉只用于归因的。 */
const TRACKING_PARAMS = [
  /^utm_/i, /^spm$/i, /^from$/i, /^ref$/i, /^ref_src$/i, /^source$/i,
  /^share_/i, /^vd_source$/i, /^fbclid$/i, /^gclid$/i, /^_ga$/i,
  /^msclkid$/i, /^scm$/i, /^bsource$/i,
]

/**
 * URL 规范化 —— 跨源去重的基础。
 * 同一篇文章从 Bing 和掘金拿到时 query 串往往不同，不归一就会重复展示。
 */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.protocol = u.protocol === 'http:' ? 'https:' : u.protocol
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '')
    u.hash = ''
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.some((re) => re.test(key))) u.searchParams.delete(key)
    }
    u.searchParams.sort()
    // 去掉尾部斜杠，但根路径保留
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1)
    return u.toString()
  } catch {
    return raw.trim()
  }
}

export function hashUrl(raw: string): string {
  return createHash('sha1').update(normalizeUrl(raw)).digest('hex').slice(0, 20)
}

/** 标题指纹：去标点、去空白、小写，用于 trigram 相似度比较 */
export function titleFingerprint(title: string): string {
  return toHalfWidth(title)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 生成 trigram 集合。中文按字切三元组，英文同样适用。 */
export function trigrams(s: string): Set<string> {
  const out = new Set<string>()
  const chars = [...s]
  if (chars.length < 3) {
    if (chars.length) out.add(chars.join(''))
    return out
  }
  for (let i = 0; i <= chars.length - 3; i++) out.add(chars.slice(i, i + 3).join(''))
  return out
}

/** Jaccard 相似度，用于判定两条不同链接是否在讲同一件事 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const t of a) if (b.has(t)) inter++
  return inter / (a.size + b.size - inter)
}

export function stripHtml(s: string | undefined | null): string {
  if (!s) return ''
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export type TextLanguage = 'zh' | 'en' | 'mixed'

/**
 * 轻量内容语种识别，用于展示层筛选，不参与 Query Expansion。
 * 只看来源会把 Bing 的中英文结果混在一起；这里按中文字符与拉丁词的占比判断。
 */
export function detectLanguage(input: string): TextLanguage {
  const text = stripHtml(input)
  const zhChars = text.match(/[\p{Script=Han}]/gu)?.length ?? 0
  const enWords = text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g)?.length ?? 0

  if (zhChars === 0 && enWords === 0) return 'mixed'
  if (zhChars === 0) return 'en'
  if (enWords === 0) return 'zh'
  if (zhChars >= Math.max(4, enWords * 2)) return 'zh'
  if (enWords >= Math.max(3, zhChars * 2)) return 'en'
  return 'mixed'
}
