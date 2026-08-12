import { sql, now } from '../db/index.js'
import { loadRunResults, type ResultRow } from '../pipeline/dto.js'
import { rescoreRun } from '../pipeline/rescore.js'
import { AiUnavailable, checkAvailable, UNAVAILABLE_TEXT, type UnavailableReason } from './client.js'
import {
  applyEvaluation,
  evaluateNow,
  loadCandidates,
  markFailed,
  markSkipped,
  reuseEvaluations,
} from './evaluate.js'
import {
  loadSummaryCandidates,
  reuseSummary,
  saveSummary,
  summarizeStream,
  type StoredSummary,
} from './summarize.js'

/**
 * AI 分析的编排层：评估 → 重算 → 摘要。
 *
 * 这里的每一步都可以失败，而且**任何一步失败都不该让整次查询失败** ——
 * 用户已经拿到聚合列表了，AI 是增益不是前提。所以全程只往 hooks 里报告状态，
 * 不往上抛异常；调用方（WS / worker）不需要写一遍 try-catch。
 */

export interface AnalyzeHooks {
  /** 降级：AI 关了 / 没凭据 / 预算用尽。reason 决定前端显示哪句话 */
  onUnavailable?: (reason: UnavailableReason, text: string) => void
  /** 评分写回并重算完成，带最新排序的整页结果 */
  onScored?: (rows: ResultRow[]) => void
  /** 摘要 overview 的增量文本 */
  onSummaryDelta?: (delta: string) => void
  onSummary?: (summary: StoredSummary, reused: boolean) => void
  onError?: (stage: 'evaluate' | 'summarize', message: string) => void
}

export interface AnalyzeArgs {
  runId: number
  /** 用户原文，进 prompt 用它而不是规范化后的形式 */
  query: string
  keywordNorm: string
  intent?: string
  signal?: AbortSignal
  /** 关掉摘要：Batches 的第一阶段只评估，摘要要等重排完才有意义 */
  summarize?: boolean
  hooks?: AnalyzeHooks
}

export interface AnalyzeOutcome {
  unavailable: UnavailableReason | null
  reusedCount: number
  evaluatedCount: number
  summary: StoredSummary | null
  summaryReused: boolean
}

export async function analyzeRun(args: AnalyzeArgs): Promise<AnalyzeOutcome> {
  const { runId, query, keywordNorm, intent = 'other', signal, summarize = true, hooks } = args
  const out: AnalyzeOutcome = {
    unavailable: null,
    reusedCount: 0,
    evaluatedCount: 0,
    summary: null,
    summaryReused: false,
  }

  const reason = checkAvailable()
  if (reason) {
    // 降级不是错误：结果照常展示，只是没有 AI 分量。
    // 标 skipped 而不是留 pending，否则前端的「AI 评分中…」骨架会一直转。
    markSkipped(runId)
    out.unavailable = reason
    hooks?.onUnavailable?.(reason, UNAVAILABLE_TEXT[reason])
    // 这一推不能省：前端此刻手里的还是初排消息里那份 ai_status='pending'，
    // 不把 skipped 推过去，骨架屏就永远停在那儿。
    hooks?.onScored?.(loadRunResults(runId))
    return out
  }

  out.reusedCount = reuseEvaluations(runId, keywordNorm)
  const candidates = loadCandidates(runId)

  if (candidates.length) {
    try {
      const verdicts = await evaluateNow(query, intent, candidates, signal)
      out.evaluatedCount = applyEvaluation(candidates, verdicts)
    } catch (e) {
      markFailed(candidates.map((c) => c.rowId))
      report(hooks, 'evaluate', e)
    }
  }

  // top N 之外的条目从没打算评估，明确标记，别让它们停在 pending
  markSkipped(runId)
  rescoreRun(runId)
  hooks?.onScored?.(loadRunResults(runId))

  if (!summarize) return out

  try {
    const reused = reuseSummary(keywordNorm, runId)
    if (reused) {
      // 复制一份挂到这次 run 下，历史回看与分享链接才是自洽的
      saveSummary(runId, { payload: reused, model: reused.model ?? 'reused', tokens: 0 })
      out.summary = { ...reused, runId }
      out.summaryReused = true
      hooks?.onSummary?.(out.summary, true)
      return out
    }

    const items = loadSummaryCandidates(runId)
    if (!items.length) return out

    const result = await summarizeStream(query, items, {
      onDelta: hooks?.onSummaryDelta,
      signal,
    })
    saveSummary(runId, result)
    out.summary = { ...result.payload, runId, model: result.model, createdAt: now() }
    hooks?.onSummary?.(out.summary, false)
  } catch (e) {
    report(hooks, 'summarize', e)
  }

  return out
}

/** 预算是在评估与摘要**之间**用尽的，这种情况要报降级而不是报错 */
function report(hooks: AnalyzeHooks | undefined, stage: 'evaluate' | 'summarize', e: unknown): void {
  if (e instanceof AiUnavailable) {
    hooks?.onUnavailable?.(e.reason, e.message)
    return
  }
  const message = e instanceof Error ? e.message : String(e)
  console.warn(`[ai] ${stage} 失败：${message}`)
  hooks?.onError?.(stage, message)
}

/** 取一次 run 的关键词信息，Batches 回填时要靠它重建 prompt */
export function runContext(runId: number): { query: string; keywordNorm: string } | null {
  const row = sql<{ keyword_text: string; keyword_norm: string | null }>(
    `SELECT keyword_text, keyword_norm FROM search_runs WHERE id = ?`,
  ).get(runId)
  if (!row) return null
  return { query: row.keyword_text, keywordNorm: row.keyword_norm ?? '' }
}
