import type OpenAI from 'openai'
import type { ChatCompletion } from 'openai/resources/chat/completions'

import { config } from '../config.js'
import { sql, tx, now } from '../db/index.js'
import { rescoreRun } from '../pipeline/rescore.js'
import { runContext } from './analyze.js'
import {
  aiAvailable,
  buildOpenAIBody,
  chatCompletion,
  getClient,
  recordUsage,
  type ModelParams,
} from './client.js'
import { toTokenUsage, type TokenUsage } from './pricing.js'
import {
  applyEvaluation,
  buildEvalParams,
  loadCandidates,
  markFailed,
  markSkipped,
  parseEvaluation,
  reuseEvaluations,
  type EvalCandidate,
} from './evaluate.js'
import {
  buildSummaryParams,
  loadSummaryCandidates,
  parseSummary,
  saveSummary,
} from './summarize.js'

/**
 * 文件式 Batches —— 定时任务专用的省钱通道。
 *
 * 定时抓取本来就没人在等结果（推送发生在有新增的时候，不是评分完成的时候），
 * 用实时接口去付双倍的钱没有道理。Batches 全项五折，代价是最长 24 小时才返回。
 *
 * OpenAI 兼容服务的批次接口是「JSONL 上传 → 建批次 → 轮询 → 下载结果文件」。
 * 不少兼容服务商不支持这套（OpenRouter、硅基流动等）：提交返回 400/403/404/405
 * 时自动降级为逐条实时调用，算下来的账只是比五折贵一倍，任务不会丢。
 *
 * 两阶段而不是一次提交：摘要要基于**重排后**的 top 20，而重排依赖评估结果，
 * 同一个批次里没法串行。所以评估回填后再把摘要排进下一批。
 */

type Kind = 'evaluate' | 'summarize'

interface ItemRow {
  id: number
  custom_id: string
  kind: Kind
  run_id: number
  batch_id: string | null
  row_ids: string | null
  status: string
}

const ITEM_COLS = `id, custom_id, kind, run_id, batch_id, row_ids, status`

/** custom_id 必须在批次内唯一；用 kind+runId 也顺便保证了同一 run 不会重复排队 */
const customIdOf = (kind: Kind, runId: number): string => `${kind}-run${runId}`

export function enqueueBatchItem(kind: Kind, runId: number): boolean {
  try {
    sql(
      `INSERT INTO ai_batch_items (custom_id, kind, run_id, status, created_at, updated_at)
       VALUES (?,?,?, 'pending', ?, ?)`,
    ).run(customIdOf(kind, runId), kind, runId, now(), now())
    return true
  } catch (e) {
    // UNIQUE 冲突 = 这个 run 的这类任务已经排过队，属于预期
    if (e instanceof Error && /UNIQUE|constraint/i.test(e.message)) return false
    throw e
  }
}

function setItem(
  id: number,
  patch: { status: string; batchId?: string | null; rowIds?: number[]; error?: string },
): void {
  sql(
    `UPDATE ai_batch_items SET status=?, batch_id=COALESCE(?, batch_id),
       row_ids=COALESCE(?, row_ids), error=?, updated_at=? WHERE id=?`,
  ).run(
    patch.status,
    patch.batchId ?? null,
    patch.rowIds ? JSON.stringify(patch.rowIds) : null,
    patch.error ?? null,
    now(),
    id,
  )
}

/**
 * 提交时记下的行 id 数组 → 回填时的 (idx, rowId) 配对。
 *
 * 不在回填时重新查一次候选集：批次可能跑 24 小时，期间 results 的
 * ai_status 与 score 都可能被别的路径动过，重查出来的顺序未必还是提交时那个，
 * idx 一旦错位，评分就会**静默地贴到错误的条目上** —— 这种错没有任何报错信号。
 */
function pairsOf(item: ItemRow): { rowId: number; idx: number }[] {
  if (!item.row_ids) return []
  try {
    const ids = JSON.parse(item.row_ids) as number[]
    return ids.map((rowId, idx) => ({ rowId, idx }))
  } catch {
    return []
  }
}

/**
 * 为一个待办项重建请求参数。
 *
 * 刻意在提交时重建、而不是入队时就把 params 存下来：从入队到提交之间
 * 结果可能被别的路径评过（比如用户手动搜了同一个词），重建能自动跳过那些条目，
 * 存快照则会照着旧状态再付一次钱。
 */
function buildRequest(item: ItemRow): {
  custom_id: string
  params: ModelParams
  candidates?: EvalCandidate[]
} | null {
  const ctx = runContext(item.run_id)
  if (!ctx) return null

  if (item.kind === 'evaluate') {
    reuseEvaluations(item.run_id, ctx.keywordNorm)
    const candidates = loadCandidates(item.run_id)
    if (!candidates.length) return null
    return {
      custom_id: item.custom_id,
      params: buildEvalParams(ctx.query, 'other', candidates),
      candidates,
    }
  }

  const items = loadSummaryCandidates(item.run_id)
  if (!items.length) return null
  return { custom_id: item.custom_id, params: buildSummaryParams(ctx.query, items) }
}

/**
 * 待办项 → 批次 JSONL。每行一个请求，body 与实时路径共用 buildOpenAIBody，
 * 两条路线的请求体永远一致。
 */
export function renderBatchRequests(
  requests: { custom_id: string; params: ModelParams }[],
): string {
  return requests
    .map((r) =>
      JSON.stringify({
        custom_id: r.custom_id,
        method: 'POST',
        url: '/v1/chat/completions',
        // 批次里不做 json_schema→json_object 的试探（没法逐条重试），
        // 按整体策略解析好的 mode 直接落地
        body: buildOpenAIBody(r.params, {
          jsonMode: config.ai.jsonMode === 'json_object' ? 'json_object' : 'json_schema',
        }),
      }),
    )
    .join('\n')
}

/** 解析批次结果文件的每一行。不是合法条目就返回 null（日志会说明） */
export interface BatchResultLine {
  custom_id: string
  response?: { status_code: number; body: ChatCompletion }
  error?: { message?: string } | null
}

export function parseBatchResultLine(line: string): BatchResultLine | null {
  try {
    const parsed = JSON.parse(line) as BatchResultLine
    if (typeof parsed.custom_id !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * 攒够一批就提交；服务商不支持批次接口时降级逐条实时跑。
 *
 * 提交的候选条目在这里**重新**加载，所以进程重启不影响：待办项在表里，
 * 下一次 flush 会照常把它们捞出来。
 */
export async function flushBatch(): Promise<number> {
  if (!config.ai.batchEnabled || !aiAvailable()) return 0

  const pending = sql<ItemRow>(
    `SELECT ${ITEM_COLS} FROM ai_batch_items
      WHERE status = 'pending' ORDER BY created_at LIMIT 100`,
  ).all()
  if (!pending.length) return 0

  const requests: { custom_id: string; params: ModelParams }[] = []
  const included: { item: ItemRow; rowIds?: number[] }[] = []

  for (const item of pending) {
    const built = buildRequest(item)
    if (!built) {
      // 没东西可评（run 被删了、或已经被别的路径评完了）：直接收尾，不占批次名额
      setItem(item.id, { status: 'skipped' })
      if (item.kind === 'evaluate') markSkipped(item.run_id)
      continue
    }
    requests.push({ custom_id: built.custom_id, params: built.params })
    included.push({ item, rowIds: built.candidates?.map((c) => c.rowId) })
  }
  if (!requests.length) return 0

  try {
    const jsonl = renderBatchRequests(requests)
    const { File } = await import('node:buffer')
    const file = await getClient().files.create({
      file: new File([jsonl], 'requests.jsonl', { type: 'application/jsonl' }),
      purpose: 'batch',
    })
    const batch = await getClient().batches.create({
      input_file_id: file.id,
      endpoint: '/v1/chat/completions',
      completion_window: '24h',
    })
    tx(() => {
      sql(
        `INSERT INTO ai_batches (batch_id, status, item_count, submitted_at)
         VALUES (?, 'in_progress', ?, ?)`,
      ).run(batch.id, requests.length, now())
      for (const { item, rowIds } of included) {
        setItem(item.id, { status: 'submitted', batchId: batch.id, rowIds })
      }
    })
    console.log(`[ai] 提交批次 ${batch.id}，${requests.length} 个请求`)
    return requests.length
  } catch (e) {
    // 只有「服务商明确不收批次」这类永久性拒绝才降级实时；
    // 网络抖动 / 429 / 5xx 留在 pending 下一轮再试（提交本身是幂等的）
    if (isPermanentBatchRejection(e)) {
      console.warn(
        `[ai] 批次提交被拒（${msg(e)}），降级逐条实时执行 ${requests.length} 个请求`,
      )
      return await drainSequentially(included, requests)
    }
    console.error(`[ai] 批次提交失败：${msg(e)}`)
    for (const { item } of included) setItem(item.id, { status: 'pending', error: msg(e) })
    return 0
  }
}

/** 400/401/403/404/405/422/501 —— 服务商没这套接口或者拒绝上传，重试多少次都一样 */
function isPermanentBatchRejection(e: unknown): boolean {
  const status = (e as { status?: unknown })?.status
  return (
    typeof status === 'number' &&
    [400, 401, 403, 404, 405, 422, 501].includes(status)
  )
}

/**
 * 实时降级：并发 2 逐条跑完这批请求。
 * 结果的回填逻辑与批次路径共用 applyText —— 两边必须一致，已用相同的落库断言隔离开。
 */
export async function drainSequentially(
  included: { item: ItemRow; rowIds?: number[] }[],
  requests: { custom_id: string; params: ModelParams }[],
): Promise<number> {
  const pairs: { item: ItemRow; rowIds?: number[]; params: ModelParams }[] = []
  for (let i = 0; i < requests.length; i++) {
    const inc = included[i]!
    pairs.push({ ...inc, params: requests[i]!.params })
  }

  const workers = Array.from(
    { length: Math.min(2, pairs.length) },
    async (): Promise<number> => {
      let applied = 0
      while (pairs.length) {
        const { item, params } = pairs.shift()!
        try {
          // 不做可用性检查：flushBatch 入口已经 aiAvailable() 过了
          const res = await callModelProbe(params)
          if (res) {
            if (applyText(item, res.text, params.model, res.tokens)) applied++
          }
        } catch (e) {
          const detail = msg(e)
          failItem(item, detail)
        }
      }
      return applied
    },
  )
  const results = await Promise.all(workers)
  return results.reduce((a, b) => a + b, 0)
}

/** 绕过可用性守卫的逐条调用：让并发 worker 专注干请求与记账两件事 */
async function callModelProbe(params: ModelParams): Promise<{ text: string; tokens: number } | null> {
  const req = await chatCompletion(getClient(), params, undefined)
  const usage = toTokenUsage(req.usage ?? {})
  recordUsage(req.model, usage)
  if (req.choices[0]?.finish_reason === 'content_filter') {
    throw new Error('模型拒绝了该请求（内容被安全过滤器拦截）')
  }
  const text = req.choices.map((c) => c.message.content ?? '').join('')
  return {
    text,
    tokens: usage.input + usage.output + usage.cacheWrite + usage.cacheRead,
  }
}

/** 轮询未结束的批次，结束的就地回填 */
export async function pollBatches(): Promise<number> {
  if (!config.ai.batchEnabled) return 0

  const open = sql<{ id: number; batch_id: string; submitted_at: number }>(
    `SELECT id, batch_id, submitted_at FROM ai_batches WHERE status = 'in_progress'`,
  ).all()
  if (!open.length) return 0

  let applied = 0
  for (const b of open) {
    try {
      const remote = await getClient().batches.retrieve(b.batch_id)
      if (remote.status === 'completed') {
        applied += await drainBatch(b.id, b.batch_id, remote)
        continue
      }
      if (['failed', 'expired', 'cancelled'].includes(remote.status)) {
        failBatch(b.id, b.batch_id, `批次 ${remote.status}`)
        continue
      }
      // validating / in_progress / finalizing：还没结束。批次上限 24 小时，
      // 超龄仍未结束的判失败，否则待办项会永远挂在 submitted，
      // 对应的 results 行也就永远停在 pending。
      if (now() - b.submitted_at > config.ai.batchMaxAgeMs) {
        failBatch(b.id, b.batch_id, '批次超时未结束')
      }
    } catch (e) {
      console.error(`[ai] 轮询批次 ${b.batch_id} 出错：${msg(e)}`)
    }
  }
  return applied
}

async function drainBatch(
  rowId: number,
  batchId: string,
  batch: OpenAI.Batch,
): Promise<number> {
  if (!batch.output_file_id) {
    failBatch(rowId, batchId, '批次 completed 但没有 output_file_id')
    return 0
  }

  const items = sql<ItemRow>(`SELECT ${ITEM_COLS} FROM ai_batch_items WHERE batch_id = ?`).all(
    batchId,
  )
  const byCustomId = new Map(items.map((i) => [i.custom_id, i]))

  let applied = 0
  const res = await getClient().files.content(batch.output_file_id)
  const text = await res.text()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const entry = parseBatchResultLine(line)
    if (!entry) {
      console.warn(`[ai] 批次 ${batchId} 结果行不是合法条目，跳过`)
      continue
    }
    const item = byCustomId.get(entry.custom_id)
    if (!item) continue
    byCustomId.delete(entry.custom_id)
    if (applyOne(item, entry)) applied++
  }

  // 结果流里没出现的条目（理论上不该发生）标失败，不留悬空状态
  for (const orphan of byCustomId.values()) {
    setItem(orphan.id, { status: 'failed', error: '批次结果里缺少该请求' })
    if (orphan.kind === 'evaluate') markSkipped(orphan.run_id)
  }

  sql(`UPDATE ai_batches SET status='ended', ended_at=? WHERE id=?`).run(now(), rowId)
  console.log(`[ai] 批次 ${batchId} 回填完成：${applied}/${items.length}`)
  return applied
}

function applyOne(item: ItemRow, entry: BatchResultLine): boolean {
  const ok =
    entry.response &&
    entry.response.status_code === 200 &&
    entry.response.body &&
    !entry.error
  if (!ok) {
    const detail =
      entry.error?.message ?? (entry.response ? `HTTP ${entry.response.status_code}` : 'unknown')
    failItem(item, detail)
    return false
  }

  const msg = entry.response!.body
  // batch:true → 按五折记账，这样用量页能直接看出定时任务省了多少
  recordUsage(msg.model, toTokenUsage(msg.usage ?? {}), { batch: true })
  return applyText(
    item,
    msg.choices.map((c) => c.message.content ?? '').join(''),
    msg.model,
    msg.usage?.completion_tokens ?? 0,
  )
}

/**
 * 回填一条待办项（批次与实时降级共用）。
 * 返回是否成功；失败方自己负责标状态，不往上抛。
 */
export function applyText(item: ItemRow, text: string, model: string, tokens: number): boolean {
  try {
    if (item.kind === 'evaluate') {
      applyEvaluation(pairsOf(item), parseEvaluation(text))
      markSkipped(item.run_id)
      rescoreRun(item.run_id)
      setItem(item.id, { status: 'done' })
      // 评估回填后才轮到摘要：它要基于重排后的 top 20
      enqueueBatchItem('summarize', item.run_id)
    } else {
      const payload = parseSummary(text)
      saveSummary(item.run_id, { payload, model, tokens })
      setItem(item.id, { status: 'done' })
    }
    return true
  } catch (e) {
    failItem(item, msg(e))
    return false
  }
}

function failItem(item: ItemRow, detail: string): void {
  setItem(item.id, { status: 'failed', error: detail })
  if (item.kind === 'evaluate') {
    markFailed(pairsOf(item).map((p) => p.rowId))
    markSkipped(item.run_id)
  }
}

function failBatch(rowId: number, batchId: string, error: string): void {
  tx(() => {
    sql(`UPDATE ai_batches SET status='failed', ended_at=?, error=? WHERE id=?`).run(now(), error, rowId)
    const items = sql<ItemRow>(
      `SELECT ${ITEM_COLS} FROM ai_batch_items WHERE batch_id = ? AND status = 'submitted'`,
    ).all(batchId)
    for (const it of items) failItem(it, error)
  })
  console.error(`[ai] 批次 ${batchId} 判失败：${error}`)
}

/**
 * 提交与轮询两条定时循环。
 * 进程重启后 in_progress 的批次会被 pollBatches 自然接管 —— 状态都在表里，
 * 不依赖内存，这也是当初把批次落库而不是记在变量里的原因。
 */
export function startBatchRunner(): () => void {
  // AI 整体关掉时连轮询都不该发生：那会对着一个明确关闭的功能发网络请求
  if (!config.ai.batchEnabled || !config.ai.enabled) {
    console.log('[ai] Batches 未启用，定时任务将走实时接口')
    return () => {}
  }

  const flush = setInterval(() => {
    void flushBatch().catch((e) => console.error('[ai] flush 出错', e))
  }, config.ai.batchFlushMs)
  const poll = setInterval(() => {
    void pollBatches().catch((e) => console.error('[ai] poll 出错', e))
  }, config.ai.batchPollMs)

  // 启动时立刻轮询一次，把上次进程留下的批次收掉
  void pollBatches().catch(() => {})

  console.log(
    `[ai] Batches 启动：每 ${config.ai.batchFlushMs / 1000}s 提交、每 ${config.ai.batchPollMs / 1000}s 轮询`,
  )
  return () => {
    clearInterval(flush)
    clearInterval(poll)
  }
}

export function batchStats(): { status: string; n: number }[] {
  return sql<{ status: string; n: number }>(
    `SELECT status, count(*) AS n FROM ai_batch_items GROUP BY status`,
  ).all()
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))