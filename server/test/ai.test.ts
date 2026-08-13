import { describe, it, expect, beforeEach } from 'vitest'

import { ensureSchema, sql, now } from '../src/db/index.js'
import { queryFor, type Expansion } from '../src/ai/expand.js'
import {
  applyEvaluation,
  loadCandidates,
  renderCandidates,
  reuseEvaluations,
  markSkipped,
  type EvalCandidate,
} from '../src/ai/evaluate.js'
import { extractOverview } from '../src/ai/summarize.js'
import { estimateCost, priceOf, toTokenUsage, emptyUsage } from '../src/ai/pricing.js'
import { evaluationSchema, expansionSchema } from '../src/ai/schemas.js'
import { rescoreRun } from '../src/pipeline/rescore.js'
import { scoreAll, rank, dedupe } from '../src/pipeline/rank.js'
import { providerMap } from '../src/providers/index.js'

// 建表。setup.ts 只能设 env（见那边的说明），schema 在这里落地。
ensureSchema()

// ── Query Expansion 的分派 ───────────────────────────────────────────

const expansion = (over: Partial<Expansion> = {}): Expansion => ({
  zh: ['大模型', '大语言模型'],
  en: ['large language model', 'LLM'],
  intent: 'other',
  language: 'zh',
  origin: 'ai',
  ...over,
})

describe('扩展词分派（中文词派给 HN 必然零命中，这是刚需不是优化）', () => {
  it('英文源拿英文词，中文源拿中文词', () => {
    const e = expansion()
    expect(queryFor(providerMap.get('hackernews')!, e, '大模型')).toBe('large language model')
    expect(queryFor(providerMap.get('arxiv')!, e, '大模型')).toBe('large language model')
    expect(queryFor(providerMap.get('juejin')!, e, '大模型')).toBe('大模型')
  })

  it('双语源跟着原查询的语种走，不硬塞翻译词', () => {
    const bing = providerMap.get('bing')!
    expect(queryFor(bing, expansion({ language: 'zh' }), '大模型')).toBe('大模型')
    expect(queryFor(bing, expansion({ language: 'en' }), 'llm')).toBe('large language model')
  })

  it('某一侧为空时回落到原词，不能把空串发给上游', () => {
    const e = expansion({ en: [], zh: ['  '] })
    expect(queryFor(providerMap.get('hackernews')!, e, 'sora')).toBe('sora')
    expect(queryFor(providerMap.get('juejin')!, e, 'sora')).toBe('sora')
  })

  it('中文源与 Bing 强制优先使用用户原词，避免长事件被压缩成宽泛短词', () => {
    const e = expansion({ zh: ['胖东来 许昌 老店 关闭'], language: 'zh' })
    const original = '胖东来许昌老店关闭周边商户发声'
    expect(queryFor(providerMap.get('juejin')!, e, original)).toBe(original)
    expect(queryFor(providerMap.get('bing')!, e, original)).toBe(original)
  })
})

// ── 流式摘要的增量抽取 ───────────────────────────────────────────────

describe('从半截 JSON 里抽 overview（流式摘要的地基）', () => {
  it('字段还没出现时什么都不吐', () => {
    expect(extractOverview('{')).toBe('')
    expect(extractOverview('{"over')).toBe('')
    expect(extractOverview('{"overview"')).toBe('')
    expect(extractOverview('{"overview":')).toBe('')
  })

  it('随着 chunk 到达单调增长', () => {
    expect(extractOverview('{"overview": "OpenAI')).toBe('OpenAI')
    expect(extractOverview('{"overview": "OpenAI 发布了')).toBe('OpenAI 发布了')
  })

  it('字符串闭合后不再吐后续字段的内容', () => {
    expect(extractOverview('{"overview":"完事了","themes":[{"title":"不该出现"}]}')).toBe('完事了')
  })

  it('转义序列被切在中间时先不吐，避免半个转义符漏出去', () => {
    expect(extractOverview('{"overview":"第一行\\')).toBe('第一行')
    expect(extractOverview('{"overview":"第一行\\n第二行')).toBe('第一行\n第二行')
    expect(extractOverview('{"overview":"他说\\"你好\\"')).toBe('他说"你好"')
  })

  it('\\u 码点没写全时同样先不吐', () => {
    expect(extractOverview('{"overview":"A\\u00')).toBe('A')
    expect(extractOverview('{"overview":"A\\u4e2d')).toBe('A中')
  })

  it('抽出来的内容与 JSON.parse 的结果一致', () => {
    const payload = { overview: '含"引号"、换行\n与反斜杠\\的正文', themes: [] }
    const json = JSON.stringify(payload)
    expect(extractOverview(json)).toBe(payload.overview)
  })
})

// ── 计价与预算 ───────────────────────────────────────────────────────

describe('成本估算（预算熔断的依据）', () => {
  it('Batches 全项五折', () => {
    const u = { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 }
    const at = Date.UTC(2026, 9, 1) // 优惠期后，避免被限时价干扰
    expect(estimateCost('claude-sonnet-5', u, { at, batch: true })).toBeCloseTo(
      estimateCost('claude-sonnet-5', u, { at }) / 2,
      10,
    )
  })

  it('缓存写入更贵、命中更便宜 —— 不分开算就看不出缓存有没有回本', () => {
    const at = Date.UTC(2026, 9, 1)
    const base = estimateCost('claude-sonnet-5', { ...emptyUsage(), input: 100_000 }, { at })
    const write = estimateCost('claude-sonnet-5', { ...emptyUsage(), cacheWrite: 100_000 }, { at })
    const read = estimateCost('claude-sonnet-5', { ...emptyUsage(), cacheRead: 100_000 }, { at })
    expect(write).toBeCloseTo(base * 1.25, 10)
    expect(read).toBeCloseTo(base * 0.1, 10)
  })

  it('限时优惠价到期后自动回落', () => {
    expect(priceOf('claude-sonnet-5', Date.UTC(2026, 7, 1)).input).toBe(2)
    expect(priceOf('claude-sonnet-5', Date.UTC(2026, 9, 1)).input).toBe(3)
  })

  it('未知模型按 Sonnet 档估，宁可高估也不能让熔断失效', () => {
    expect(priceOf('some-future-model').input).toBe(3)
  })

  it('usage 缺字段按 0，不让 null 传染成 NaN', () => {
    expect(toTokenUsage({ prompt_tokens: 5, completion_tokens: null })).toEqual({
      input: 5,
      output: 0,
      cacheWrite: 0,
      cacheRead: 0,
    })
  })

  it('OpenAI 兼容 usage 的缓存命中要映射到 cacheRead', () => {
    expect(
      toTokenUsage({
        prompt_tokens: 10,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 7 },
      }),
    ).toEqual({ input: 10, output: 3, cacheWrite: 0, cacheRead: 7 })
  })
})

// ── structured output 的校验 ────────────────────────────────────────

describe('模型返回的校验（脏数据不该拖垮整批）', () => {
  it('相关性越界时钳位而不是判失败', () => {
    const parsed = evaluationSchema.parse({
      items: [
        { idx: 0, relevance: 140, importance: 'high', credibility: 'high', credibilityReasons: [], tags: [] },
        { idx: 1, relevance: -20, importance: 'low', credibility: 'low', credibilityReasons: [], tags: [] },
      ],
    })
    expect(parsed.items[0]!.relevance).toBe(100)
    expect(parsed.items[1]!.relevance).toBe(0)
  })

  it('枚举取值非法时整条不通过', () => {
    const bad = evaluationSchema.safeParse({
      items: [{ idx: 0, relevance: 50, importance: '非常重要', credibility: 'high', credibilityReasons: [], tags: [] }],
    })
    expect(bad.success).toBe(false)
  })

  it('扩展结果的语种枚举受限', () => {
    expect(expansionSchema.safeParse({ zh: ['a'], en: ['b'], intent: 'product', language: 'jp' }).success).toBe(
      false,
    )
  })
})

// ── 评分回填与重算（要动数据库）────────────────────────────────────

let runSeq = 0

/** 造一次 run 与若干结果行，返回 runId */
function seedRun(
  keywordNorm: string,
  items: { title: string; sourceId?: string; crossRefs?: number; publishedAt?: number; score?: number }[],
): number {
  const runId = sql(
    `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
     VALUES (?,?, 'live', ?, 'done')`,
  ).run(keywordNorm, keywordNorm, now()).lastInsertRowid

  items.forEach((it, i) => {
    sql(
      `INSERT INTO results (run_id, source_id, title, url, url_hash, snippet, published_at,
         cross_refs, ai_status, relevance, credibility, credibility_reasons, base_score, score, created_at)
       VALUES (?,?,?,?,?,?,?,?, 'pending', ?, 'medium', '[]', ?, ?, ?)`,
    ).run(
      runId,
      it.sourceId ?? 'bing',
      it.title,
      `https://example.com/r${++runSeq}`,
      `hash-${runSeq}`,
      '摘要',
      it.publishedAt ?? now(),
      it.crossRefs ?? 1,
      50,
      it.score ?? 1 - i * 0.1,
      it.score ?? 1 - i * 0.1,
      now(),
    )
  })
  return runId
}

const verdict = (idx: number, over: Partial<Record<string, unknown>> = {}) => ({
  idx,
  relevance: 90,
  importance: 'high' as const,
  credibility: 'high' as const,
  credibilityReasons: ['3 个独立来源报道'],
  tags: ['多模态'],
  ...over,
})

describe('评分回填', () => {
  let runId = 0
  let candidates: EvalCandidate[] = []

  beforeEach(() => {
    runId = seedRun('sora', [{ title: 'A' }, { title: 'B' }, { title: 'C' }])
    candidates = loadCandidates(runId)
  })

  it('候选按分数降序，idx 从 0 连续编号', () => {
    expect(candidates.map((c) => c.title)).toEqual(['A', 'B', 'C'])
    expect(candidates.map((c) => c.idx)).toEqual([0, 1, 2])
  })

  it('按 idx 精确配对写回', () => {
    applyEvaluation(candidates, [verdict(1, { importance: 'critical', relevance: 77 })])
    const rows = sql<{ title: string; ai_status: string; relevance: number; importance: string | null }>(
      `SELECT title, ai_status, relevance, importance FROM results WHERE run_id = ? ORDER BY id`,
    ).all(runId)
    expect(rows[1]).toMatchObject({ title: 'B', ai_status: 'done', relevance: 77, importance: 'critical' })
  })

  it('模型漏掉的条目标 failed，不能一直停在 pending 让骨架屏转到天荒地老', () => {
    applyEvaluation(candidates, [verdict(0)])
    const statuses = sql<{ ai_status: string }>(
      `SELECT ai_status FROM results WHERE run_id = ? ORDER BY id`,
    ).all(runId)
    expect(statuses.map((s) => s.ai_status)).toEqual(['done', 'failed', 'failed'])
  })

  it('越界 idx 直接忽略，不会把评分贴到别的条目上', () => {
    applyEvaluation(candidates, [verdict(99, { relevance: 5 })])
    const rows = sql<{ relevance: number }>(`SELECT relevance FROM results WHERE run_id = ?`).all(runId)
    expect(rows.every((r) => r.relevance === 50)).toBe(true)
  })

  it('重复 idx 只认第一条', () => {
    applyEvaluation(candidates, [verdict(0, { relevance: 88 }), verdict(0, { relevance: 11 })])
    const row = sql<{ relevance: number }>(
      `SELECT relevance FROM results WHERE run_id = ? ORDER BY id LIMIT 1`,
    ).get(runId)
    expect(row!.relevance).toBe(88)
  })

  it('markSkipped 只动 pending，不覆盖已经评好的结果', () => {
    applyEvaluation(candidates.slice(0, 1), [verdict(0)])
    markSkipped(runId)
    const statuses = sql<{ ai_status: string }>(
      `SELECT ai_status FROM results WHERE run_id = ? ORDER BY id`,
    ).all(runId)
    expect(statuses.map((s) => s.ai_status)).toEqual(['done', 'skipped', 'skipped'])
  })
})

describe('结果复用（同一关键词 TTL 内不重复付钱）', () => {
  it('同关键词命中复用，且不进这次的候选集', () => {
    const first = seedRun('sora', [{ title: '同一篇文章' }])
    applyEvaluation(loadCandidates(first), [verdict(0, { relevance: 93 })])

    // 第二次 run 用同一个 url_hash
    const second = sql(
      `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
       VALUES ('sora','sora','live',?, 'done')`,
    ).run(now()).lastInsertRowid
    const hash = sql<{ url_hash: string }>(`SELECT url_hash FROM results WHERE run_id = ?`).get(first)!
      .url_hash
    sql(
      `INSERT INTO results (run_id, source_id, title, url, url_hash, cross_refs, ai_status,
         relevance, credibility, credibility_reasons, base_score, score, created_at)
       VALUES (?, 'bing', '同一篇文章', 'https://example.com/same', ?, 1, 'pending', 50, 'medium', '[]', 1, 1, ?)`,
    ).run(second, hash, now())

    expect(reuseEvaluations(second, 'sora')).toBe(1)
    expect(loadCandidates(second)).toHaveLength(0)
    const row = sql<{ relevance: number; ai_status: string }>(
      `SELECT relevance, ai_status FROM results WHERE run_id = ?`,
    ).get(second)
    expect(row).toMatchObject({ relevance: 93, ai_status: 'done' })
  })

  it('换个关键词就不能复用 —— 相关性是查询相关的', () => {
    const first = seedRun('sora', [{ title: '文章' }])
    applyEvaluation(loadCandidates(first), [verdict(0)])
    const hash = sql<{ url_hash: string }>(`SELECT url_hash FROM results WHERE run_id = ?`).get(first)!
      .url_hash

    const other = sql(
      `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
       VALUES ('rust','rust','live',?, 'done')`,
    ).run(now()).lastInsertRowid
    sql(
      `INSERT INTO results (run_id, source_id, title, url, url_hash, cross_refs, ai_status,
         relevance, credibility, credibility_reasons, base_score, score, created_at)
       VALUES (?, 'bing', '文章', 'https://example.com/other', ?, 1, 'pending', 50, 'medium', '[]', 1, 1, ?)`,
    ).run(other, hash, now())

    expect(reuseEvaluations(other, 'rust')).toBe(0)
    expect(loadCandidates(other)).toHaveLength(1)
  })
})

describe('AI 到达后重算综合分', () => {
  it('重要性高的条目被顶上去', () => {
    const runId = seedRun('sora', [{ title: '低价值但排前' }, { title: '重大发布' }])
    const cands = loadCandidates(runId)
    applyEvaluation(cands, [
      verdict(0, { importance: 'low', credibility: 'low', relevance: 20 }),
      verdict(1, { importance: 'critical', credibility: 'high', relevance: 98 }),
    ])
    rescoreRun(runId)

    const order = sql<{ title: string }>(
      `SELECT title FROM results WHERE run_id = ? ORDER BY score DESC`,
    ).all(runId)
    expect(order[0]!.title).toBe('重大发布')
  })

  it('没有 AI 评分时，重算结果与初排逐位相等（两条路径必须同一个分数）', () => {
    // 实时路径：内存里 dedupe + rank
    const at = 1_800_000_000_000
    const raw = [
      { title: 'arXiv 论文', url: 'https://arxiv.org/abs/1', sourceId: 'arxiv', publishedAt: at - 3600_000 },
      { title: '掘金文章', url: 'https://juejin.cn/post/2', sourceId: 'juejin', metrics: { views: 9000 } },
      { title: '另一篇掘金', url: 'https://juejin.cn/post/3', sourceId: 'juejin', metrics: { views: 12 } },
    ]
    const ranked = rank(dedupe(raw), 'sora', at)

    // 批量路径：同样的数据落库后用 rescoreRun 重算
    const runId = sql(
      `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
       VALUES ('sora','sora','live',?, 'done')`,
    ).run(now()).lastInsertRowid
    ranked.forEach((r, i) => {
      sql(
        `INSERT INTO results (run_id, source_id, title, url, url_hash, published_at, metrics,
           cross_refs, ai_status, relevance, credibility, credibility_reasons, base_score, score, created_at)
         VALUES (?,?,?,?,?,?,?,?, 'skipped', ?,?,?,?,?,?)`,
      ).run(
        runId,
        r.sourceId,
        r.title,
        r.url,
        `inv-${i}`,
        r.publishedAt ?? null,
        r.metrics ? JSON.stringify(r.metrics) : null,
        r.crossRefs,
        r.relevance,
        r.credibility,
        JSON.stringify(r.credibilityReasons),
        r.baseScore,
        0,
        now(),
      )
    })

    rescoreRun(runId, at)
    const rows = sql<{ title: string; score: number; base_score: number }>(
      `SELECT title, score, base_score FROM results WHERE run_id = ?`,
    ).all(runId)
    for (const row of rows) expect(row.score).toBeCloseTo(row.base_score, 12)
  })

  it('AI 的等级与规则兜底走同一套权重', () => {
    const base = {
      sourceId: 'bing',
      title: 't',
      url: 'https://a.com',
      crossRefs: 1,
      relevance: 100,
      metrics: undefined,
    }
    const [critical, low] = scoreAll([
      { ...base, importance: 'critical', credibility: 'high' },
      { ...base, importance: 'low', credibility: 'low' },
    ])
    expect(critical!).toBeGreaterThan(low!)
  })
})

describe('送进模型的渲染', () => {
  it('带编号、来源与交叉印证 —— 可信度最强的信号必须出现在输入里', () => {
    const runId = seedRun('sora', [{ title: 'OpenAI 发布 Sora', sourceId: 'arxiv', crossRefs: 3 }])
    const text = renderCandidates('Sora', 'product', loadCandidates(runId))
    expect(text).toContain('查询词：Sora')
    expect(text).toContain('查询意图：product')
    expect(text).toContain('[0] OpenAI 发布 Sora')
    expect(text).toContain('交叉印证 3 源')
    expect(text).toContain('arXiv')
  })

  it('单一来源也要明说，不能让模型以为没写就是有印证', () => {
    const runId = seedRun('sora', [{ title: '孤例' }])
    expect(renderCandidates('Sora', 'other', loadCandidates(runId))).toContain('单一来源')
  })
})
