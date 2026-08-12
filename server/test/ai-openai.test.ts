import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type OpenAI from 'openai'

import { ensureSchema, sql, now } from '../src/db/index.js'
import {
  buildOpenAIBody,
  chatCompletion,
  chatCompletionStream,
  isSchemaRejection,
  extractJson,
  callJson,
  _resetForTests,
  _setClientForTests,
  type ModelParams,
} from '../src/ai/client.js'
import { config } from '../src/config.js'
import {
  applyText,
  drainSequentially,
  enqueueBatchItem,
  parseBatchResultLine,
  renderBatchRequests,
} from '../src/ai/batch.js'
import { buildEvalParams, type EvalCandidate } from '../src/ai/evaluate.js'

ensureSchema()

const params: ModelParams = {
  model: 'test-model',
  max_tokens: 100,
  system: '系统提示词',
  messages: [{ role: 'user', content: '用户消息' }],
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  } as const,
}

const completion = (text: string) => ({
  model: 'test-model',
  choices: [{ message: { content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

function fakeStream(chunks: unknown[]): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const c of chunks) yield c
    },
  }
}

function fakeClient(create: (body: Record<string, unknown>) => unknown): OpenAI {
  const fn = vi.fn(create as never)
  return { chat: { completions: { create: fn } } } as unknown as OpenAI
}

beforeEach(() => _resetForTests())

// ── 请求体组装 ──────────────────────────────────────────────────────

describe('buildOpenAIBody（OpenAI 兼容请求体）', () => {
  it('system 插到 messages[0]，schema 转 response_format 的 json_schema', () => {
    const body = buildOpenAIBody(params)
    expect(body.messages).toEqual([
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '用户消息' },
    ])
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'output', schema: params.schema },
  })
})

// ── extractJson ─────────────────────────────────────────────────────

describe('extractJson（从杂讯中提取 JSON）', () => {
  it('纯 JSON 直接返回', () => {
    expect(extractJson('{"a":1}')).toBe('{"a":1}')
  })

  it('剥离 code fence', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toBe('{"a":1}')
    expect(extractJson('```{"a":1}```')).toBe('{"a":1}')
  })

  it('跳过前缀文字，取第一个 { 到最后一个 }', () => {
    expect(extractJson('Here is the result: {"a":1} done.')).toBe('{"a":1}')
    expect(extractJson('前言 {"a":1} 后语 {"b":2}')).toBe('{"a":1} 后语 {"b":2}')
  })

  it('数组也支持', () => {
    expect(extractJson('result: [1,2,3]')).toBe('[1,2,3]')
  })

  it('无法识别时返回原文', () => {
    expect(extractJson('no json here')).toBe('no json here')
  })
})

// ── callJson ────────────────────────────────────────────────────────

describe('callJson（结构化调用 + 纠错重试）', () => {
  const origEnabled = config.ai.enabled

  beforeEach(() => {
    _resetForTests()
    ;(config.ai as { enabled: boolean }).enabled = true
  })

  afterEach(() => {
    ;(config.ai as { enabled: boolean }).enabled = origEnabled
    sql(`DELETE FROM llm_usage`).run()
  })

  it('首次成功直接返回', async () => {
    const c = fakeClient(() => completion('{"ok":true}'))
    _setClientForTests(c)
    const r = await callJson(params, (text) => JSON.parse(text) as { ok: boolean })
    expect(r).toEqual({ ok: true })
    expect(c.chat.completions.create).toHaveBeenCalledTimes(1)
  })

  it('首次解析失败 → 自动附纠错提示重试一次', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(completion('wrong'))       // 第一次返回无法解析的内容
      .mockResolvedValueOnce(completion('{"ok":true}')) // 第二次修正
    _setClientForTests({ chat: { completions: { create } } } as unknown as OpenAI)

    const parse = (text: string) => {
      const o = JSON.parse(text) as Record<string, unknown>
      if (typeof o.ok !== 'boolean') throw new Error('missing ok')
      return o as { ok: boolean }
    }
    const r = await callJson(params, parse)
    expect(r).toEqual({ ok: true })
    expect(create).toHaveBeenCalledTimes(2)
    // 第二次请求的 user 消息里包含纠错信息
    const retryBody = create.mock.calls[1]![0] as { messages: { role: string; content: string }[] }
    const lastMsg = retryBody.messages[retryBody.messages.length - 1]!
    expect(lastMsg.role).toBe('user')
    expect(lastMsg.content).toContain('不符合要求')
  })

  it('两次都失败则抛出', async () => {
    const create = vi.fn().mockResolvedValue(completion('bad'))
    _setClientForTests({ chat: { completions: { create } } } as unknown as OpenAI)

    const parse = () => { throw new Error('nope') }
    await expect(callJson(params, parse)).rejects.toThrow('nope')
    expect(create).toHaveBeenCalledTimes(2)
  })
})

  it('不传 schema 就不带 response_format', () => {
    const body = buildOpenAIBody({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'u' }] })
    expect(body.response_format).toBeUndefined()
  })

  it('json_object 模式直接给 {type: json_object}，且 system 追加含 "JSON" 字样的提示', () => {
    const body = buildOpenAIBody(params, { jsonMode: 'json_object' })
    expect(body.response_format).toEqual({ type: 'json_object' })
    // DeepSeek 等强制要求消息里出现 "json" 字样，否则 400
    const system = body.messages[0] as { role: string; content: string }
    expect(system.role).toBe('system')
    expect(system.content).toContain('JSON')
    expect(system.content).toContain('系统提示词')
  })

  it('json_object 模式下没有 system 时也补一条含 "JSON" 的提示', () => {
    const body = buildOpenAIBody(
      { model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'u' }], schema: {} },
      { jsonMode: 'json_object' },
    )
    expect(body.messages[0]).toMatchObject({ role: 'system' })
    expect(String(body.messages[0]!.content)).toContain('JSON')
  })

  it('带 reasoning_effort 时原样透传（推理模型专用，非推理模型不要传）', () => {
    const body = buildOpenAIBody({ ...params, reasoning_effort: 'low' })
    expect(body.reasoning_effort).toBe('low')
    const plain = buildOpenAIBody(params)
    expect(plain.reasoning_effort).toBeUndefined()
  })
})

// ── json_schema 被拒的判定与降级重试 ───────────────────────────────

describe('json_schema → json_object 降级', () => {
  it('400/422 且提到 schema 关键词才算「服务商不认」', () => {
    expect(isSchemaRejection({ status: 400, message: 'Unsupported response_format: json_schema' })).toBe(true)
    expect(isSchemaRejection({ status: 422, message: 'invalid schema provided' })).toBe(true)
    expect(isSchemaRejection({ status: 400, message: 'bad request' })).toBe(false)
    expect(isSchemaRejection({ status: 500, message: 'json_schema broke' })).toBe(false)
    expect(isSchemaRejection(new Error('boom'))).toBe(false)
  })

  it('被拒后自动用 json_object 重试，并记住这个服务商的脾气', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce({ status: 400, message: 'Unsupported response_format: json_schema' })
      .mockResolvedValueOnce(completion('{"ok":true}'))
    const c = { chat: { completions: { create } } } as unknown as OpenAI

    const r = await chatCompletion(c, params)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[0]![0].response_format.type).toBe('json_schema')
    expect(create.mock.calls[1]![0].response_format.type).toBe('json_object')
    expect(r.choices[0]!.message.content).toBe('{"ok":true}')

    // 记住了 —— 下一次直接 json_object，不再白试一次
    await chatCompletion(c, params)
    expect(create).toHaveBeenCalledTimes(3)
    expect(create.mock.calls[2]![0].response_format.type).toBe('json_object')
  })

  it('非 schema 类错误直接抛出不重试', async () => {
    const err = { status: 429, message: 'rate limited' }
    const create = vi.fn().mockRejectedValueOnce(err)
    const c = { chat: { completions: { create } } } as unknown as OpenAI
    await expect(chatCompletion(c, params)).rejects.toMatchObject(err)
    expect(create).toHaveBeenCalledTimes(1)
  })
})

// ── 流式 ───────────────────────────────────────────────────────────

describe('chatCompletionStream（增量 overview 的地基）', () => {
  it('逐 chunk 累计全文，onText 收到快照，usage 取最后一块', async () => {
    const chunks = fakeStream([
      { choices: [{ delta: { content: '{"overview": "你好' } }] },
      { choices: [{ delta: { content: '世界"}' } }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ])
    const c = fakeClient(() => chunks)

    const seen: string[] = []
    const r = await chatCompletionStream(c, params, { onText: (full) => seen.push(full) })

    expect(seen).toEqual(['{"overview": "你好', '{"overview": "你好世界"}'])
    expect(r.text).toBe('{"overview": "你好世界"}')
    expect(r.usage).toEqual({ input: 10, output: 5, cacheWrite: 0, cacheRead: 0 })
    expect(r.filtered).toBe(false)
  })

  it('include_usage 被拒时退回不带 usage 的流', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce({ status: 400, message: 'stream_options include_usage unsupported' })
      .mockResolvedValueOnce(fakeStream([{ choices: [{ delta: { content: 'x' } }] }]))
    const c = { chat: { completions: { create } } } as unknown as OpenAI

    const r = await chatCompletionStream(c, params)
    expect(create.mock.calls[0]![0].stream).toBe(true)
    expect(create.mock.calls[0]![0].stream_options).toEqual({ include_usage: true })
    expect(create.mock.calls[1]![0].stream_options).toBeUndefined()
    expect(r.text).toBe('x')
    expect(r.usage).toBeNull()
  })

  it('content_filter 会标记出来，由上层报拒绝', async () => {
    const chunks = fakeStream([
      { choices: [{ delta: { content: 'no' }, finish_reason: 'content_filter' }] },
    ])
    const r = await chatCompletionStream(fakeClient(() => chunks), params)
    expect(r.filtered).toBe(true)
  })
})

// ── 文件式批次 ─────────────────────────────────────────────────────

const cand = (rowId: number, idx: number): EvalCandidate => ({
  rowId,
  idx,
  sourceId: 'bing',
  title: '标题',
  url: 'https://example.com/x',
  snippet: null,
  publishedAt: null,
  metrics: null,
  crossRefs: 1,
})

describe('批次 JSONL 与结果解析', () => {
  it('每行是 {custom_id, method, url, body}，body 与实时路径同构', () => {
    const jsonl = renderBatchRequests([
      { custom_id: 'evaluate-run1', params: buildEvalParams('Sora', 'other', [cand(1, 0)]) },
    ])
    const row = JSON.parse(jsonl) as Record<string, unknown>
    expect(row.custom_id).toBe('evaluate-run1')
    expect(row.method).toBe('POST')
    expect(row.url).toBe('/v1/chat/completions')
    const body = row.body as { messages: { role: string }[]; response_format: { type: string } }
    expect(body.messages[0]!.role).toBe('system')
    expect(body.response_format.type).toBe('json_schema')
  })

  it('成功行与错误行都能解析', () => {
    const ok = parseBatchResultLine(
      JSON.stringify({
        custom_id: 'evaluate-run1',
        response: { status_code: 200, body: completion('{}') },
      }),
    )
    expect(ok!.custom_id).toBe('evaluate-run1')
    expect(ok!.response!.status_code).toBe(200)

    const err = parseBatchResultLine(JSON.stringify({ custom_id: 'x', error: { message: 'boom' } }))
    expect(err!.error!.message).toBe('boom')

    expect(parseBatchResultLine('not json')).toBeNull()
    expect(parseBatchResultLine('{"foo":1}')).toBeNull()
  })
})

// ── 实时降级路径 ───────────────────────────────────────────────────

let runSeq = 0

function seedRun(): { runId: number; rowA: number; rowB: number } {
  const runId = sql(
    `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
     VALUES ('Sora','sora','live',?, 'done')`,
  ).run(now()).lastInsertRowid as number
  const rowA = sql(
    `INSERT INTO results (run_id, source_id, title, url, url_hash, snippet, published_at,
       cross_refs, ai_status, relevance, credibility, credibility_reasons, base_score, score, created_at)
     VALUES (?, 'bing', 'A', 'https://a.com', ?, 's', ?, 1, 'pending', 50, 'medium', '[]', 1, 1, ?)`,
  ).run(runId, `h-a-${++runSeq}`, now(), now()).lastInsertRowid as number
  const rowB = sql(
    `INSERT INTO results (run_id, source_id, title, url, url_hash, snippet, published_at,
       cross_refs, ai_status, relevance, credibility, credibility_reasons, base_score, score, created_at)
     VALUES (?, 'bing', 'B', 'https://b.com', ?, 's', ?, 1, 'pending', 50, 'medium', '[]', 1, 1, ?)`,
  ).run(runId, `h-b-${runSeq}`, now(), now()).lastInsertRowid as number
  return { runId, rowA, rowB }
}

interface ItemRowLike {
  id: number
  custom_id: string
  kind: string
  run_id: number
  batch_id: string | null
  row_ids: string | null
  status: string
}

function loadItem(runId: number): ItemRowLike {
  const row = sql<ItemRowLike>(
    `SELECT id, custom_id, kind, run_id, batch_id, row_ids, status
       FROM ai_batch_items WHERE run_id = ?`,
  ).get(runId)!
  return { ...row }
}

const verdictsText = JSON.stringify({
  items: [
    { idx: 0, relevance: 91, importance: 'critical', credibility: 'high', credibilityReasons: ['3 源印证'], tags: ['a'] },
    { idx: 1, relevance: 40, importance: 'low', credibility: 'medium', credibilityReasons: ['单一来源'], tags: [] },
  ],
})

describe('批次不支持时的逐条实时降级', () => {
  it('逐条调用 → 回填评分 → 重排 → 排摘要 → 记账', async () => {
    const { runId, rowA, rowB } = seedRun()
    enqueueBatchItem('evaluate', runId)
    sql(`UPDATE ai_batch_items SET row_ids = ? WHERE run_id = ?`).run(
      JSON.stringify([rowA, rowB]),
      runId,
    )
    const item = loadItem(runId)

    const c = fakeClient(() => completion(verdictsText))
    _setClientForTests(c)

    const applied = await drainSequentially(
      [{ item: item as never, rowIds: [rowA, rowB] }],
      [
        {
          custom_id: item.custom_id,
          params: buildEvalParams('Sora', 'other', [cand(rowA, 0), cand(rowB, 1)]),
        },
      ],
    )

    expect(applied).toBe(1)
    expect(loadItem(runId).status).toBe('done')
    const rows = sql<{ title: string; ai_status: string; relevance: number; importance: string | null }>(
      `SELECT title, ai_status, relevance, importance FROM results WHERE run_id = ? ORDER BY id`,
    ).all(runId)
    expect(rows[0]).toMatchObject({ title: 'A', ai_status: 'done', relevance: 91, importance: 'critical' })
    expect(rows[1]).toMatchObject({ title: 'B', ai_status: 'done', relevance: 40, importance: 'low' })

    // 评估回填后把摘要排进下一批
    const summaryItem = sql<{ kind: string }>(
      `SELECT kind FROM ai_batch_items WHERE run_id = ? AND custom_id LIKE 'summarize-run%'`,
    ).all(runId)
    expect(summaryItem.some((r) => r.kind === 'summarize')).toBe(true)

    // 走了实时路径要记账（不带 batch 标记）
    const usageRow = sql<{ calls: number; input_tokens: number }>(
      `SELECT calls, input_tokens FROM llm_usage WHERE model = 'test-model'`,
    ).get()
    expect(usageRow).toMatchObject({ calls: 1, input_tokens: 10 })
  })

  it('调用失败 → 待办项 failed、结果行不悬空', async () => {
    const { runId, rowA } = seedRun()
    enqueueBatchItem('evaluate', runId)
    sql(`UPDATE ai_batch_items SET row_ids = ? WHERE run_id = ?`).run(JSON.stringify([rowA]), runId)
    const item = loadItem(runId)

    _setClientForTests(fakeClient(() => {
      throw { status: 500, message: 'upstream exploded' }
    }))

    const applied = await drainSequentially(
      [{ item: item as never, rowIds: [rowA] }],
      [{ custom_id: item.custom_id, params: buildEvalParams('Sora', 'other', [cand(rowA, 0)]) }],
    )

    expect(applied).toBe(0)
    expect(loadItem(runId).status).toBe('failed')
    const statuses = sql<{ ai_status: string }>(
      `SELECT ai_status FROM results WHERE run_id = ? ORDER BY id`,
    ).all(runId)
    expect(statuses.map((r) => r.ai_status)).toEqual(['failed', 'skipped'])
  })

  it('applyText 对摘要条目存 overview', () => {
    const { runId } = seedRun()
    enqueueBatchItem('summarize', runId)
    const item = loadItem(runId)

    const ok = applyText(
      item as never,
      JSON.stringify({ overview: '哦了', themes: [], timeline: [], relatedQueries: ['sora2'] }),
      'test-model',
      42,
    )
    expect(ok).toBe(true)
    expect(loadItem(runId).status).toBe('done')
    const s = sql<{ overview: string; tokens: number }>(`SELECT overview, tokens FROM summaries WHERE run_id = ?`).get(runId)
    expect(s).toMatchObject({ overview: '哦了', tokens: 42 })
  })
})