import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'

import { config } from '../config.js'
import { sql } from '../db/index.js'
import { checkAvailable, todaySpendUsd, UNAVAILABLE_TEXT } from '../ai/client.js'
import { batchStats } from '../ai/batch.js'
import { loadSummary } from '../ai/summarize.js'

interface UsageRow {
  date: string
  model: string
  calls: number
  input_tokens: number
  output_tokens: number
  cache_write_tokens: number
  cache_read_tokens: number
  cost_estimate: number
}

export const usageRoutes = new Hono()
  /**
   * LLM 用量与成本。
   *
   * 缓存写入与命中分开展示不是为了好看：写入按 1.25×、命中按 0.1× 计。
   * 只有部分 OpenAI 兼容服务商会报缓存命中（prompt_tokens_details.cached_tokens），
   * cache_read 一直是 0 不代表没缓存，也可能是服务商没报。
   */
  .get(
    '/usage',
    zValidator('query', z.object({ days: z.coerce.number().int().min(1).max(365).default(30) })),
    (c) => {
      const days = c.req.valid('query').days
      const rows = sql<UsageRow>(
        `SELECT * FROM llm_usage WHERE date >= ? ORDER BY date DESC, model`,
      ).all(dayKey(Date.now() - days * 86_400_000))

      const total = rows.reduce(
        (a, r) => ({
          calls: a.calls + r.calls,
          inputTokens: a.inputTokens + r.input_tokens,
          outputTokens: a.outputTokens + r.output_tokens,
          cacheWriteTokens: a.cacheWriteTokens + r.cache_write_tokens,
          cacheReadTokens: a.cacheReadTokens + r.cache_read_tokens,
          costUsd: a.costUsd + r.cost_estimate,
        }),
        { calls: 0, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 0 },
      )

      const reason = checkAvailable()
      const spentToday = todaySpendUsd()

      return c.json({
        available: reason === null,
        reason,
        reasonText: reason ? UNAVAILABLE_TEXT[reason] : null,
        budget: {
          dailyUsd: config.ai.dailyBudgetUsd,
          spentTodayUsd: spentToday,
          remainingUsd: Math.max(0, config.ai.dailyBudgetUsd - spentToday),
        },
        models: {
          expand: config.ai.expandModel,
          evaluate: config.ai.evalModel,
          summary: config.ai.summaryModel,
        },
        total,
        // 成本按天汇总；按模型的明细一并给出，便于判断该换哪个档位
        daily: groupByDate(rows),
        batch: { enabled: config.ai.batchEnabled, items: batchStats() },
      })
    },
  )

  /** 某次 run 的摘要。历史回看与分享链接走这里，不必重新跑一遍 AI。 */
  .get('/summaries/:runId', zValidator('param', z.object({ runId: z.coerce.number().int() })), (c) => {
    const s = loadSummary(c.req.valid('param').runId)
    return s ? c.json({ summary: s }) : c.json({ error: '该 run 还没有摘要' }, 404)
  })

function groupByDate(rows: UsageRow[]): {
  date: string
  costUsd: number
  calls: number
  models: { model: string; calls: number; costUsd: number; cacheReadTokens: number }[]
}[] {
  const byDate = new Map<string, UsageRow[]>()
  for (const r of rows) {
    const arr = byDate.get(r.date) ?? []
    arr.push(r)
    byDate.set(r.date, arr)
  }
  return [...byDate.entries()].map(([date, rs]) => ({
    date,
    costUsd: rs.reduce((a, r) => a + r.cost_estimate, 0),
    calls: rs.reduce((a, r) => a + r.calls, 0),
    models: rs.map((r) => ({
      model: r.model,
      calls: r.calls,
      costUsd: r.cost_estimate,
      cacheReadTokens: r.cache_read_tokens,
    })),
  }))
}

/** 与 client.ts 的 todayKey 同口径：本地日期，不用 UTC */
function dayKey(at: number): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
