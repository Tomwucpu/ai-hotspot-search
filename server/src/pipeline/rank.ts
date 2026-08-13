import { config } from '../config.js'
import { providerMap } from '../providers/index.js'
import type { RawResult } from '../providers/types.js'
import { hashUrl, jaccard, normalizeUrl, titleFingerprint, trigrams, toHalfWidth } from '../lib/text.js'

export type Importance = 'critical' | 'high' | 'medium' | 'low'
export type CredLevel = 'high' | 'medium' | 'low'

/** 重要性等级 → 数值。critical 与 low 拉到 5 倍差，否则分级在综合分里体现不出来。 */
export const IMPORTANCE_WEIGHT: Record<Importance, number> = {
  critical: 1.0,
  high: 0.75,
  medium: 0.45,
  low: 0.2,
}

export const CREDIBILITY_WEIGHT: Record<CredLevel, number> = { high: 0.9, medium: 0.55, low: 0.2 }

export interface RankedResult extends RawResult {
  urlHash: string
  dedupGroup: string
  crossRefs: number
  /** 同组内被合并掉的其它来源 */
  alsoFrom: string[]
  relevance: number // 0-100，M1 为规则分；M2 由 AI 覆写
  credibility: CredLevel
  credibilityReasons: string[]
  /** 源内归一后的互动热度 0-1，可跨源比较。 */
  heatScore: number
  baseScore: number
  /** results 表的行 id，落库后回填 —— AI 评估要靠它把评分写回对应行 */
  rowId?: number
  /** 增量判定的结果，仅定时/手动触发有意义 */
  isNew?: boolean
}

/**
 * 打分所需的最小输入。
 *
 * 实时路径的数据在内存里（RankedResult），Batches 回填时数据只在 results 表里，
 * 两条路径必须算出**同一个分数**，否则同一条内容会因为走了哪条路而排名不同。
 * 抽出这个结构就是为了让两边共用一份打分实现。
 */
export interface ScoreInput {
  sourceId: string
  title: string
  url: string
  publishedAt?: number
  metrics?: RawResult['metrics']
  crossRefs: number
  relevance: number
  /** AI 给的等级。未评估时留空，由规则代理兜底 */
  importance?: Importance | null
  credibility?: CredLevel | null
}


/** 标题相似度达到此值即判为同一件事。0.65 是折中：更低会误合并，更高会漏合并。 */
const TITLE_SIM_THRESHOLD = 0.65

/**
 * 去重分两层：
 *  1. URL 规范化后完全相同 → 必然同一条
 *  2. URL 不同但标题 trigram 相似度高 → 同一事件的不同来源报道
 * 第二层正是「多源交叉印证」的来源，也是可信度里最客观的信号。
 */
export function dedupe(results: RawResult[]): RankedResult[] {
  const groups: { key: string; fp: Set<string>; members: RawResult[] }[] = []
  const byUrlHash = new Map<string, number>() // urlHash → group index

  for (const r of results) {
    const uh = hashUrl(r.url)
    const existing = byUrlHash.get(uh)
    if (existing !== undefined) {
      groups[existing]!.members.push(r)
      continue
    }

    const fp = trigrams(titleFingerprint(r.title))
    let matched = -1
    for (let i = 0; i < groups.length; i++) {
      if (jaccard(fp, groups[i]!.fp) >= TITLE_SIM_THRESHOLD) {
        matched = i
        break
      }
    }

    if (matched >= 0) {
      groups[matched]!.members.push(r)
      byUrlHash.set(uh, matched)
    } else {
      groups.push({ key: uh, fp, members: [r] })
      byUrlHash.set(uh, groups.length - 1)
    }
  }

  const out: RankedResult[] = []
  for (const g of groups) {
    // 组内选代表：权威度高的优先，同权威度取有时间的、互动量大的
    const sorted = [...g.members].sort((a, b) => {
      const aa = providerMap.get(a.sourceId)?.authority ?? 0.5
      const ba = providerMap.get(b.sourceId)?.authority ?? 0.5
      if (aa !== ba) return ba - aa
      return engagementRaw(b) - engagementRaw(a)
    })
    const rep = sorted[0]!
    const sources = [...new Set(g.members.map((m) => m.sourceId))]

    out.push({
      ...rep,
      url: normalizeUrl(rep.url),
      urlHash: hashUrl(rep.url),
      dedupGroup: g.key,
      crossRefs: sources.length,
      alsoFrom: sources.filter((s) => s !== rep.sourceId),
      relevance: 0,
      credibility: 'medium',
      credibilityReasons: [],
      heatScore: 0.5,
      baseScore: 0,
    })
  }
  return out
}

function engagementRaw(r: { metrics?: RawResult['metrics'] }): number {
  const m = r.metrics
  if (!m) return 0
  // 各指标量级差异极大，先做对数压缩再加权，避免播放量单项吃掉全部权重
  return (
    Math.log1p(m.points ?? 0) * 1.0 +
    Math.log1p(m.comments ?? 0) * 1.2 +
    Math.log1p(m.likes ?? 0) * 0.8 +
    Math.log1p(m.views ?? 0) * 0.4
  )
}

/**
 * 互动量按源内 z-score 归一。
 * HN 的 points（几十~几百）和 B站播放量（几万~几百万）直接相加是没有意义的，
 * 必须先在各自源内部标准化，才能跨源比较「在自己圈子里有多热」。
 */
function normalizedEngagement<T extends { sourceId: string; metrics?: RawResult['metrics'] }>(
  items: T[],
): Map<T, number> {
  const bySource = new Map<string, T[]>()
  for (const it of items) {
    const arr = bySource.get(it.sourceId) ?? []
    arr.push(it)
    bySource.set(it.sourceId, arr)
  }

  const out = new Map<T, number>()
  for (const [, group] of bySource) {
    const raw = group.map(engagementRaw)
    const mean = raw.reduce((a, b) => a + b, 0) / raw.length
    const variance = raw.reduce((a, b) => a + (b - mean) ** 2, 0) / raw.length
    const sd = Math.sqrt(variance)

    group.forEach((it, i) => {
      // 源内只有一条、或全部相同（sd=0）时，z-score 无意义，给中位值 0.5
      const z = sd < 1e-6 ? 0 : (raw[i]! - mean) / sd
      out.set(it, clamp01(0.5 + z / 4)) // ±2σ 映射到 [0,1]
    })
  }
  return out
}

/** 时效衰减，半衰期可配。无发布时间的条目给 0.5，不奖不罚。 */
function freshness(publishedAt: number | undefined, nowMs: number): number {
  if (!publishedAt) return 0.5
  const ageHours = Math.max(0, (nowMs - publishedAt) / 3_600_000)
  return Math.pow(0.5, ageHours / config.freshnessHalfLifeHours)
}

/**
 * M1 的规则相关性：AI 未介入时的兜底。
 * 命中标题权重高于命中摘要；全词命中高于部分命中。
 */
export function ruleRelevance(r: RawResult, query: string): number {
  const q = toHalfWidth(query).toLowerCase().trim()
  if (!q) return 50
  const terms = queryTerms(q)
  const title = toHalfWidth(r.title).toLowerCase()
  const snippet = toHalfWidth(r.snippet ?? '').toLowerCase()

  let score = 0
  for (const t of terms) {
    if (title.includes(t)) score += 60 / terms.length
    else if (snippet.includes(t)) score += 30 / terms.length
  }
  // 整串命中标题额外加分
  if (terms.length > 1 && title.includes(q)) score += 20
  return Math.min(100, Math.round(score))
}

/**
 * 上游召回的最低质量闸门。
 *
 * 搜索接口会返回只命中一个普通字/词的兜底结果，例如查询“胖东来许昌老店关闭”时，
 * Bing 返回“胖”的字典页，掘金返回只含“关闭”的旧技术文。多词查询至少命中两项；
 * 单词查询仍保留正常召回。
 */
export function isRelevantResult(r: RawResult, query: string): boolean {
  const terms = queryTerms(query)
  if (!terms.length) return true

  const haystack = toHalfWidth(`${r.title}\n${r.snippet ?? ''}`).toLowerCase()
  const matched = terms.filter((term) => haystack.includes(term))
  if (terms.length === 1) return matched.length === 1
  // 两词查询（如“QQ 更新”）必须两项都命中；否则仍会保留只谈“更新”的旧文。
  if (terms.length === 2) return matched.length === 2
  return matched.length >= Math.min(2, terms.length)
}

function queryTerms(query: string): string[] {
  const normalized = toHalfWidth(query).toLowerCase().trim()
  if (!normalized) return []

  const locale = /[\p{Script=Han}]/u.test(normalized) ? 'zh-CN' : 'en'
  const parts = [...new Intl.Segmenter(locale, { granularity: 'word' }).segment(normalized)]
  const segmented: string[] = []
  let hanRun = ''
  let hanRunEnd = -1
  const flushHanRun = () => {
    if (hanRun.length > 1) segmented.push(hanRun)
    hanRun = ''
    hanRunEnd = -1
  }

  for (const part of parts) {
    if (!part.isWordLike) continue
    const term = part.segment.trim().replace(/[’']s$/i, '')
    if (!term) continue
    if (/^[\p{Script=Han}]$/u.test(term)) {
      if (hanRun && part.index !== hanRunEnd) flushHanRun()
      hanRun += term
      hanRunEnd = part.index + part.segment.length
      continue
    }
    flushHanRun()
    segmented.push(term)
  }
  flushHanRun()

  const useful = segmented.filter(Boolean)
  return [...new Set(useful.length ? useful : [normalized])]
}

/**
 * 可信度启发式（非事实核查）。四个信号里交叉印证数是最客观的，权重最高。
 * 必须同时产出 reasons —— 只给结论不给依据的可信度标记会误导用户。
 */
export function assessCredibility(r: {
  sourceId: string
  title: string
  url: string
  crossRefs: number
}): {
  level: CredLevel
  reasons: string[]
  numeric: number
} {
  const reasons: string[] = []
  let score = 0.5

  if (r.crossRefs >= 3) {
    score += 0.3
    reasons.push(`${r.crossRefs} 个独立来源报道`)
  } else if (r.crossRefs === 2) {
    score += 0.15
    reasons.push('2 个独立来源报道')
  }

  const authority = providerMap.get(r.sourceId)?.authority ?? 0.5
  score += (authority - 0.5) * 0.4
  if (authority >= 0.8) reasons.push('一手信源')

  // 一手出处：论文/官方域名。媒体自身的文章域名不能算“一手出处”。
  if (/arxiv\.org|doi\.org|github\.com|openai\.com|anthropic\.com|\.gov|\.edu/i.test(r.url)) {
    score += 0.1
    if (!reasons.includes('一手信源')) reasons.push('含原始出处链接')
  }

  // 措辞信号：标题党/绝对化措辞降级（M2 由 LLM 做更细的判断）
  if (/震惊|细思极恐|不转不是|彻底颠覆|史上最强|干翻|炸裂|太可怕/.test(r.title)) {
    score -= 0.2
    reasons.push('标题含情绪化措辞')
  }

  if (!reasons.length) reasons.push('单一来源，无额外佐证')

  const level = score >= 0.72 ? 'high' : score >= 0.45 ? 'medium' : 'low'
  return { level, reasons, numeric: clamp01(score) }
}

/** 无 AI 时的重要性代理：交叉印证 + 权威度 + 互动热度 */
function ruleImportance(r: { sourceId: string; crossRefs: number }, engagement: number): number {
  const authority = providerMap.get(r.sourceId)?.authority ?? 0.5
  return clamp01(0.4 * Math.min(1, (r.crossRefs - 1) / 2) + 0.3 * authority + 0.3 * engagement)
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n))

/**
 * 综合分。**唯一**的打分实现，实时路径与 Batches 回填路径都走这里。
 *
 * AI 只替换 relevance / importance / credibility 三个分量，
 * freshness 与 engagement 与有没有 AI 无关，两种情况下算法完全一致 ——
 * 这样「AI 评分到达」引起的排序变化就只来自 AI 真正改变的那部分。
 */
export function scoreAll(items: ScoreInput[], nowMs = Date.now()): number[] {
  return scoreAllWithHeat(items, heatAll(items), nowMs)
}

/** 源内 z-score 归一后的互动热度，供单独的“热度排序”持久化使用。 */
export function heatAll(items: ScoreInput[]): number[] {
  const eng = normalizedEngagement(items)
  return items.map((it) => eng.get(it) ?? 0.5)
}

function scoreAllWithHeat(items: ScoreInput[], heat: number[], nowMs: number): number[] {
  const w = config.scoreWeights

  return items.map((it, i) => {
    const e = heat[i] ?? 0.5
    return (
      w.relevance * clamp01(it.relevance / 100) +
      w.importance * (it.importance ? IMPORTANCE_WEIGHT[it.importance] : ruleImportance(it, e)) +
      w.freshness * freshness(it.publishedAt, nowMs) +
      w.engagement * e +
      w.credibility *
        (it.credibility ? CREDIBILITY_WEIGHT[it.credibility] : assessCredibility(it).numeric)
    )
  })
}

/**
 * 初排：纯计算，不调 LLM。AI 评分到达后由 rescoreRun 用同一套权重重算。
 * 系数放在 config 里便于调参。
 */
export function rank(items: RankedResult[], query: string, nowMs = Date.now()): RankedResult[] {
  for (const it of items) {
    const cred = assessCredibility(it)
    it.relevance = ruleRelevance(it, query)
    it.credibility = cred.level
    it.credibilityReasons = cred.reasons
  }

  // 初排时三个 AI 分量都还没有，一律走规则兜底：这里不传 importance/credibility，
  // scoreAll 内部会用 ruleImportance 与 assessCredibility 的细粒度数值。
  const inputs = items.map((it) => ({
      sourceId: it.sourceId,
      title: it.title,
      url: it.url,
      publishedAt: it.publishedAt,
      metrics: it.metrics,
      crossRefs: it.crossRefs,
      relevance: it.relevance,
    }))
  const heat = heatAll(inputs)
  const scores = scoreAllWithHeat(inputs, heat, nowMs)
  items.forEach((it, i) => {
    it.heatScore = heat[i]!
    it.baseScore = scores[i]!
  })

  return items.sort((a, b) => b.baseScore - a.baseScore)
}
