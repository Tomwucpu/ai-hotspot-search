import { config } from '../config.js'
import { sql, now } from '../db/index.js'
import type { SearchProvider } from '../providers/types.js'
import { callJson, aiAvailable } from './client.js'
import { EXPAND_SYSTEM } from './prompts.js'
import { EXPANSION_SCHEMA, expansionSchema, type ExpansionPayload } from './schemas.js'

/**
 * Query Expansion —— 查询前跑，结果强缓存 7 天。
 *
 * M1 实测把它的定位从「锦上添花」抬成了刚需：中文关键词在 HackerNews/arXiv 上
 * 必然零命中，英文词在掘金/B站/36氪上同理。不做跨语种扩展，一半的源等于白派。
 */

export interface Expansion extends ExpansionPayload {
  /** ai = 这次真调了模型；cache = 命中 7 天缓存；fallback = 降级为原词直查 */
  origin: 'ai' | 'cache' | 'fallback'
}

const CJK = /[一-鿿぀-ヿ㐀-䶿]/

/** 降级结果：原词按自身语种放进对应数组，两边都不留空，下游无需再判空 */
function fallbackOf(keywordNorm: string): Expansion {
  const zh = CJK.test(keywordNorm)
  return {
    zh: [keywordNorm],
    en: [keywordNorm],
    intent: 'other',
    language: zh ? 'zh' : 'en',
    origin: 'fallback',
  }
}

/** 原查询必须优先。模型偶尔会把长事件词缩成宽泛短词，导致上游只按单字召回。 */
function originalFirst(values: string[], keywordNorm: string): string[] {
  const normalized = keywordNorm.trim()
  if (!normalized) return values.filter((value) => value.trim())
  const rest = values.filter(
    (value) => value.trim() && value.trim().toLowerCase() !== normalized.toLowerCase(),
  )
  return [normalized, ...rest].slice(0, 3)
}

function readCache(keywordNorm: string): Expansion | null {
  const row = sql<{ expanded: string; intent: string; language: string; expires_at: number }>(
    `SELECT expanded, intent, language, expires_at FROM query_expansions WHERE keyword_norm = ?`,
  ).get(keywordNorm)
  if (!row || row.expires_at <= now()) return null
  try {
    const { zh, en } = JSON.parse(row.expanded) as { zh: string[]; en: string[] }
    const parsed = expansionSchema.safeParse({
      zh,
      en,
      intent: row.intent,
      language: row.language,
    })
    if (!parsed.success) return null
    const originalLanguage = CJK.test(keywordNorm) ? 'zh' : 'en'
    return {
      ...parsed.data,
      zh: originalLanguage === 'zh' ? originalFirst(parsed.data.zh, keywordNorm) : parsed.data.zh,
      en: originalLanguage === 'en' ? originalFirst(parsed.data.en, keywordNorm) : parsed.data.en,
      origin: 'cache',
    }
  } catch {
    return null
  }
}

function writeCache(keywordNorm: string, e: ExpansionPayload): void {
  sql(
    `INSERT INTO query_expansions (keyword_norm, expanded, intent, language, created_at, expires_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(keyword_norm) DO UPDATE SET expanded=excluded.expanded, intent=excluded.intent,
       language=excluded.language, created_at=excluded.created_at, expires_at=excluded.expires_at`,
  ).run(
    keywordNorm,
    JSON.stringify({ zh: e.zh, en: e.en }),
    e.intent,
    e.language,
    now(),
    now() + config.ai.expansionTtlMs,
  )
}

/**
 * 扩展一个关键词。
 *
 * 三条路径的成本差别很大，所以顺序是固定的：缓存 → 不可用则降级 → 最后才调模型。
 * **任何一步失败都返回降级结果而不是抛出** —— 扩展只是让检索更准，
 * 它挂掉不该让整次查询失败。
 */
export async function expandQuery(keywordNorm: string, signal?: AbortSignal): Promise<Expansion> {
  if (!keywordNorm) return fallbackOf(keywordNorm)

  const cached = readCache(keywordNorm)
  if (cached) return cached

  if (!aiAvailable()) return fallbackOf(keywordNorm)

  try {
    const parsed = await callJson<ExpansionPayload>(
      {
        model: config.ai.expandModel,
        max_tokens: 2048,
        system: EXPAND_SYSTEM,
        messages: [{ role: 'user', content: `关键词：${keywordNorm}` }],
        schema: EXPANSION_SCHEMA,
        reasoning_effort: (config.ai.reasoningEffort as 'low' | 'medium' | 'high') || undefined,
      },
      (text) => {
        const r = expansionSchema.safeParse(JSON.parse(text))
        if (!r.success) throw new Error(`扩展结果不符合 schema：${r.error.issues[0]?.message}`)
        return r.data
      },
      { signal },
    )

    // 模型偶尔会把某一侧给成空数组；补上原词，保证每个源都有词可派
    const originalLanguage = CJK.test(keywordNorm) ? 'zh' : 'en'
    const e: ExpansionPayload = {
      ...parsed,
      zh:
        originalLanguage === 'zh'
          ? originalFirst(parsed.zh, keywordNorm)
          : parsed.zh.filter((value) => value.trim()).slice(0, 3),
      en:
        originalLanguage === 'en'
          ? originalFirst(parsed.en, keywordNorm)
          : parsed.en.filter((value) => value.trim()).slice(0, 3),
    }
    if (!e.zh.length) e.zh = [keywordNorm]
    if (!e.en.length) e.en = [keywordNorm]
    writeCache(keywordNorm, e)
    return { ...e, origin: 'ai' }
  } catch (err) {
    console.warn(`[ai] 扩展「${keywordNorm}」失败，降级为原词直查：${msg(err)}`)
    return fallbackOf(keywordNorm)
  }
}

/**
 * 给某个源挑一个检索词。
 *
 * 每源只派**一个**词，不是全部扩展词轮流搜一遍：源配额是这个产品最紧的资源
 * （Bing ≤10 次/分钟），一个关键词扩出 3 个词就是 3 倍抓取量，
 * 而扩展词按推荐度降序，第一个已经是最可能命中的那个。
 */
export function queryFor(p: SearchProvider, e: Expansion, keywordNorm: string): string {
  const pick = (arr: string[]) => arr.find((s) => s.trim()) ?? keywordNorm
  if (p.language === 'en') return pick(e.en)
  // 中文站点对长事件原文通常比模型压缩后的宽泛词更准；跨语种查询仍使用译词。
  if (p.language === 'zh') return CJK.test(keywordNorm) ? keywordNorm : pick(e.zh)
  // 双语源（Bing）跟着**原查询**的语种走：它的市场参数由查询语种决定，
  // 硬派一个翻译过的词反而会把用户带到另一个语言市场的结果里。
  return CJK.test(keywordNorm) ? keywordNorm : e.language === 'en' ? pick(e.en) : pick(e.zh)
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
