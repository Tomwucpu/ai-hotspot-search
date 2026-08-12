import OpenAI from 'openai'
import type { ChatCompletion, ChatCompletionChunk, ChatCompletionMessageParam } from 'openai/resources/chat/completions'

import { config } from '../config.js'
import { sql, now } from '../db/index.js'
import { estimateCost, toTokenUsage, type TokenUsage } from './pricing.js'

export type UnavailableReason = 'disabled' | 'no_credentials' | 'budget_exceeded'

/** AI 不可用不是错误，是一种降级状态；reason 会原样透给前端展示。 */
export class AiUnavailable extends Error {
  constructor(readonly reason: UnavailableReason, message: string) {
    super(message)
    this.name = 'AiUnavailable'
  }
}

export const UNAVAILABLE_TEXT: Record<UnavailableReason, string> = {
  disabled: 'AI 分析已关闭（AI_ENABLED=false），当前为聚合列表 + 规则排序',
  no_credentials:
    '未配置 AI_BASE_URL / AI_API_KEY / AI_MODEL，当前为聚合列表 + 规则排序',
  budget_exceeded: '今日 LLM 预算已用尽，当前为聚合列表 + 规则排序',
}

/**
 * 可用性判断：OpenAI 兼容三件套（请求地址 / key / 模型）齐了才算配好。
 * 在发请求之前就判断，而不是等每次查询都撞一个 401/400。
 */
export function hasCredentials(): boolean {
  return Boolean(config.ai.baseUrl && config.ai.apiKey && config.ai.model)
}

let client: OpenAI | null = null
/** 该进程曾收到过 json_schema 被拒 —— 之后直接走 json_object，不再每次白试一次 */
let jsonSchemaRejected = false

/** 测试注入用：替换客户端与重置运行期状态，生产代码不要碰 */
export function _resetForTests(): void {
  client = null
  jsonSchemaRejected = false
}

export function _setClientForTests(c: OpenAI | null): void {
  client = c
}

function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      baseURL: config.ai.baseUrl,
      apiKey: config.ai.apiKey,
      timeout: config.ai.requestTimeoutMs, // TS SDK 的 timeout 单位是毫秒
      maxRetries: config.ai.maxRetries,
      // 部分中转站 WAF 拦截官方 SDK 的默认 UA（OpenAI/JS …），403 "Your request was blocked"。
      // 配了 AI_USER_AGENT 就整体覆盖；defaultHeaders 合入顺序在 SDK 内置 UA 之后，能生效。
      ...(config.ai.userAgent
        ? { defaultHeaders: { 'User-Agent': config.ai.userAgent } }
        : {}),
    })
  }
  return client
}

/** 本地日期 key —— 预算是「今天花了多少」，按用户所在时区切分才符合直觉 */
function todayKey(at = Date.now()): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function todaySpendUsd(): number {
  const row = sql<{ total: number | null }>(
    `SELECT SUM(cost_estimate) AS total FROM llm_usage WHERE date = ?`,
  ).get(todayKey())
  return row?.total ?? 0
}

/**
 * 单一的可用性判断入口。所有调用点都先问它，避免每处各写一份降级逻辑。
 * 预算是**软上限**：判断发生在调用前，最后一次调用可以超出上限一点点。
 */
export function checkAvailable(): UnavailableReason | null {
  if (!config.ai.enabled) return 'disabled'
  if (!hasCredentials()) return 'no_credentials'
  if (config.ai.dailyBudgetUsd > 0 && todaySpendUsd() >= config.ai.dailyBudgetUsd) {
    return 'budget_exceeded'
  }
  return null
}

export function aiAvailable(): boolean {
  return checkAvailable() === null
}

export function requireAvailable(): void {
  const reason = checkAvailable()
  if (reason) throw new AiUnavailable(reason, UNAVAILABLE_TEXT[reason])
}

/** 用量记账。按 (日期, 模型) 累加，batch 调用单独计一行以便对比省了多少。 */
export function recordUsage(
  model: string,
  usage: TokenUsage,
  opts: { batch?: boolean; calls?: number } = {},
): number {
  const cost = estimateCost(model, usage, { batch: opts.batch })
  const key = opts.batch ? `${model} (batch)` : model
  sql(
    `INSERT INTO llm_usage (date, model, calls, input_tokens, output_tokens,
       cache_write_tokens, cache_read_tokens, cost_estimate)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(date, model) DO UPDATE SET
       calls              = calls + excluded.calls,
       input_tokens       = input_tokens + excluded.input_tokens,
       output_tokens      = output_tokens + excluded.output_tokens,
       cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
       cache_read_tokens  = cache_read_tokens + excluded.cache_read_tokens,
       cost_estimate      = cost_estimate + excluded.cost_estimate`,
  ).run(
    todayKey(),
    key,
    opts.calls ?? 1,
    usage.input,
    usage.output,
    usage.cacheWrite,
    usage.cacheRead,
    cost,
  )
  return cost
}

export interface CallResult {
  text: string
  usage: TokenUsage
  costUsd: number
  stopReason: string | null
}

/**
 * 三段流程共用的 OpenAI 兼容请求参数。
 *
 * 刻意定义成厂商无关的最小形状：各调用点只需要「模型、上限、提示词、schema」，
 * 其余（system 怎么拼、response_format 长什么样、要不要 stream）都在 client.ts
 * 里统一组装 —— 改服务商只动这一个文件。
 */
export interface ModelParams {
  model: string
  max_tokens: number
  /** system 提示词，插到 messages[0]。保持逐字节稳定（服务端自动缓存才有意义） */
  system?: string
  messages: { role: 'user'; content: string }[]
  /** 结构化输出的 JSON Schema；不传就不带 response_format */
  schema?: Record<string, unknown>
  /**
   * 推理模型的思考强度（deepseek-v4-* / o 系）。只在需要时由调用方传，
   * 非推理模型传了部分服务商会直接 400。
   */
  reasoning_effort?: 'low' | 'medium' | 'high'
}

export type JsonMode = 'json_schema' | 'json_object'

/** json_schema 被服务商拒绝过则记住，之后直接 json_object（见 jsonMode 配置注释） */
function resolveJsonMode(): JsonMode {
  if (config.ai.jsonMode !== 'auto') return config.ai.jsonMode
  return jsonSchemaRejected ? 'json_object' : 'json_schema'
}

/**
 * ModelParams → OpenAI 兼容请求体。
 * 单独拆出来供实时、流式、Batches 与 dryrun/测试共用，保证四条路径请求体完全一致。
 */
export function buildOpenAIBody(
  params: ModelParams,
  opts: { jsonMode?: JsonMode } = {},
): {
  model: string
  max_tokens: number
  messages: ChatCompletionMessageParam[]
  reasoning_effort?: 'low' | 'medium' | 'high'
  response_format?:
    | { type: 'json_schema'; json_schema: { name: string; schema: Record<string, unknown> } }
    | { type: 'json_object' }
} {
  const messages: ChatCompletionMessageParam[] = []
  if (params.system) messages.push({ role: 'system', content: params.system })
  messages.push(...params.messages)

  const body: ReturnType<typeof buildOpenAIBody> = {
    model: params.model,
    max_tokens: params.max_tokens,
    messages,
  }
  if (params.reasoning_effort) body.reasoning_effort = params.reasoning_effort
  if (params.schema) {
    const mode = opts.jsonMode ?? resolveJsonMode()
    if (mode === 'json_object') {
      // OpenAI/DeepSeek 等对 json_object 的硬性校验：整个请求里必须出现 "json" 字样，
      // 否则直接 400。提示词本身不含这个词（避免污染输出意图），所以只在
      // 这个分支给 system 追加固定的一句 —— 每次调用逐字节相同，缓存不受影响。
      const hint = '\n\n你的整个回复必须且只能是合法的 JSON 文本\n（Ensure your entire reply is valid JSON）。'
      if (params.system) messages[0] = { role: 'system', content: params.system + hint }
      else messages.unshift({ role: 'system', content: hint })
      body.response_format = { type: 'json_object' }
    } else {
      body.response_format = { type: 'json_schema', json_schema: { name: 'output', schema: params.schema } }
    }
  }
  return body
}

/**
 * 判断一次 API 错误是不是「服务商不支持 json_schema 结构化输出」。
 * 爱拒的典型是 400/422 + 提示里提 response_format / json_schema / schema 的兼容服务
 * （如 DeepSeek 只认 json_object）。其它错误（429/5xx/网络）不算，不值得为此改请求。
 */
export function isSchemaRejection(e: unknown): boolean {
  const status = (e as { status?: unknown })?.status
  if (typeof status !== 'number' || (status !== 400 && status !== 422)) return false
  const msg = (e as { message?: unknown })?.message
  return typeof msg === 'string' && /response_format|json_schema|structured|schema/i.test(msg)
}

function isStreamOptionsRejected(e: unknown): boolean {
  const status = (e as { status?: unknown })?.status
  if (status !== 400) return false
  const msg = (e as { message?: unknown })?.message
  return typeof msg === 'string' && /stream_options|include_usage/i.test(msg)
}

/**
 * 底层非流式调用（无可用性守卫，测试可直接注入假客户端）。
 * json_schema 被拒时自动降级 json_object 重试一次，并记住这个服务商的脾气。
 */
export async function chatCompletion(
  c: OpenAI,
  params: ModelParams,
  signal?: AbortSignal,
): Promise<ChatCompletion> {
  const body = buildOpenAIBody(params)
  try {
    return await c.chat.completions.create(body, { signal })
  } catch (e) {
    if (isSchemaRejection(e)) {
      jsonSchemaRejected = true
      return c.chat.completions.create(
        buildOpenAIBody(params, { jsonMode: 'json_object' }),
        { signal },
      )
    }
    throw e
  }
}

/** ChatCompletion → 内部结果。usage 字段缺失的服务商按 0，拒绝用 finish_reason 识别 */
export function fromCompletion(msg: ChatCompletion): CallResult {
  const usage = toTokenUsage(msg.usage ?? {})
  const costUsd = recordUsage(msg.model, usage)
  if (msg.choices[0]?.finish_reason === 'content_filter') {
    throw new Error('模型拒绝了该请求（内容被安全过滤器拦截）')
  }
  const text = msg.choices.map((c) => c.message.content ?? '').join('')
  if (!text.trim()) {
    throw new Error(
      `模型返回了空内容（finish_reason=${msg.choices[0]?.finish_reason ?? 'unknown'}，` +
        `大概率是推理模型把 max_tokens 全花在思考上，可设 AI_REASONING_EFFORT=low 或调大 max_tokens）`,
    )
  }
  return { text, usage, costUsd, stopReason: msg.choices[0]?.finish_reason ?? null }
}

/**
 * 非流式调用。返回拼好的文本 —— 用了结构化输出时它就是一段 JSON。
 *
 * 这里只做三件事：可用性守卫、发请求、记账。解析与降级留给各自的调用方，
 * 因为「解析失败该怎么办」在扩展、评估、摘要三处的答案并不一样。
 */
export async function callModel(params: ModelParams, signal?: AbortSignal): Promise<CallResult> {
  requireAvailable()
  return fromCompletion(await chatCompletion(getClient(), params, signal))
}

/**
 * 没有 usage 时的兜底估算：按字符数 /4 折算 token（中英文混排粗估）。
 * 只在服务商既不报 usage 又不认 include_usage 时兜底，省略号范围内误差不影响预算护栏。
 */
function estimateUsage(body: { messages: ChatCompletionMessageParam[] }, output: string): TokenUsage {
  const chars = body.messages.reduce((n, m) => n + String(m.content ?? '').length + 16, 0)
  return {
    input: Math.ceil(chars / 3),
    output: Math.ceil(output.length / 3),
    cacheWrite: 0,
    cacheRead: 0,
  }
}

async function drainStream(
  stream: AsyncIterable<ChatCompletionChunk>,
  onText?: (full: string) => void,
): Promise<{ text: string; usage: TokenUsage | null; filtered: boolean }> {
  let text = ''
  let usage: TokenUsage | null = null
  let filtered = false
  for await (const chunk of stream) {
    if (chunk.usage) usage = toTokenUsage(chunk.usage)
    const choice = chunk.choices[0]
    if (choice?.finish_reason === 'content_filter') filtered = true
    const delta = choice?.delta?.content
    if (delta) {
      text += delta
      onText?.(text)
    }
  }
  return { text, usage, filtered }
}

/**
 * 流式调用。onText 收到**累计全文** —— 摘要的增量 overview 抽取依赖这个快照，
 * 哪里截断、谁来做增量比较都由调用方决定。
 *
 * 记账与降级都在这层完成：include_usage 不认的服务商退回不带 usage 的流并估算，
 * 保住流式体验而不是整段失败。
 */
export async function callModelStream(
  params: ModelParams,
  opts: { onText?: (full: string) => void; signal?: AbortSignal } = {},
): Promise<CallResult> {
  requireAvailable()
  const drained = await chatCompletionStream(getClient(), params, opts)
  if (drained.filtered) {
    throw new Error('模型拒绝了该请求（内容被安全过滤器拦截）')
  }
  if (!drained.text.trim()) {
    throw new Error(
      `模型返回了空内容：推理模型可能把 max_tokens 全花在思考上，` +
        `可设 AI_REASONING_EFFORT=low 或调大 max_tokens`,
    )
  }
  const usage = drained.usage ?? estimateUsage(buildOpenAIBody(params), drained.text)
  const costUsd = recordUsage(params.model, usage)
  return { text: drained.text, usage, costUsd, stopReason: null }
}

/**
 * 底层流式调用（无可用性守卫，测试可直接注入假客户端）。
 * include_usage 不认的服务商退回不带 usage 的流，usage 为空由调用方兜底估算。
 */
export async function chatCompletionStream(
  c: OpenAI,
  params: ModelParams,
  opts: { onText?: (full: string) => void; signal?: AbortSignal } = {},
): Promise<{ text: string; usage: TokenUsage | null; filtered: boolean }> {
  const body = buildOpenAIBody(params)

  try {
    const stream = await c.chat.completions.create(
      { ...body, stream: true, stream_options: { include_usage: true } },
      { signal: opts.signal },
    )
    return await drainStream(stream, opts.onText)
  } catch (e) {
    if (!isStreamOptionsRejected(e)) throw e
    const stream = await c.chat.completions.create({ ...body, stream: true }, { signal: opts.signal })
    return drainStream(stream, opts.onText)
  }
}

/**
 * 从模型输出中提取 JSON。处理 code fence（```json ... ```）和前缀杂讯。
 * json_object 模式通常返回纯 JSON，但某些兼容服务或推理模型可能加额外文字。
 */
export function extractJson(text: string): string {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) return fence[1]!.trim()

  const i = text.indexOf('{')
  const j = text.lastIndexOf('}')
  if (i >= 0 && j > i) return text.slice(i, j + 1)

  const arrI = text.indexOf('[')
  const arrJ = text.lastIndexOf(']')
  if (arrI >= 0 && arrJ > arrI) return text.slice(arrI, arrJ + 1)

  return text
}

/**
 * 结构化调用助手：解析失败时附上纠错提示重试一次。
 *
 * json_object 模式没有 schema 约束，模型偶尔返回错误形状。
 * 重试时把上一次的输出与错误原因喂回去，给模型第二次机会。
 * 扩展 / 评估 / 摘要三条路径共用这一个重试逻辑。
 */
export async function callJson<T>(
  params: ModelParams,
  parse: (text: string) => T,
  opts: { attempts?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const maxAttempts = opts.attempts ?? 2
  let lastText = ''
  let lastErr: unknown = null

  for (let i = 0; i < maxAttempts; i++) {
    const p = i === 0 ? params : {
      ...params,
      messages: [
        ...params.messages,
        {
          role: 'user' as const,
          content:
            `你上一次的输出不符合要求：${lastErr instanceof Error ? lastErr.message : String(lastErr)}\n` +
            `上一次的输出（截取）：\n${lastText.slice(0, 500)}\n` +
            `请重新输出严格符合要求格式的 JSON，不要有任何多余文字。`,
        },
      ],
    }
    const { text } = await callModel(p, opts.signal)
    lastText = text
    try {
      return parse(extractJson(text))
    } catch (e) {
      lastErr = e
      if (i === maxAttempts - 1) throw e
    }
  }
  throw lastErr ?? new Error('callJson: unexpected')
}

export { getClient }