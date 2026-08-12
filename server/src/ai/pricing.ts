/**
 * 计价表与成本估算。
 *
 * 单位：美元 / 百万 token。只用于本地成本估算与预算熔断，
 * 不是账单 —— 真实账单以服务商控制台为准。
 *
 * AI 厂商无关化后模型是用户填的任意 OpenAI 兼容模型 id：价格表只覆盖
 * 常见模型，查不到就按默认档估（宁可高估），也可以直接用
 * AI_PRICE_INPUT_USD_M / AI_PRICE_OUTPUT_USD_M 填服务商的实际单价。
 */

import { config } from '../config.js'

export interface ModelPrice {
  input: number
  output: number
  /** 限时优惠价；到期后自动回落到 input/output */
  intro?: { input: number; output: number; until: number }
}

/** Date.UTC 避免本机时区把到期日提前或推后一天 */
const SONNET5_INTRO_UNTIL = Date.UTC(2026, 8, 1) // 2026-09-01 00:00 UTC

export const PRICES: Record<string, ModelPrice> = {
  // Claude 档位（早期配置沿用，历史用量页还要按这个核价）
  'claude-haiku-4-5': { input: 1.0, output: 5.0 },
  'claude-sonnet-5': {
    input: 3.0,
    output: 15.0,
    intro: { input: 2.0, output: 10.0, until: SONNET5_INTRO_UNTIL },
  },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0 },
  'claude-opus-5': { input: 5.0, output: 25.0 },
  'claude-opus-4-8': { input: 5.0, output: 25.0 },
  'claude-fable-5': { input: 10.0, output: 50.0 },
  // 常见 OpenAI 兼容模型，供估算用
  'gpt-4o': { input: 2.5, output: 10.0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
}

/** 未知模型按 Sonnet 档估，宁可高估也不要让预算熔断失效 */
const FALLBACK: ModelPrice = { input: 3.0, output: 15.0 }

/** 缓存写入溢价（默认 5 分钟 TTL）与缓存命中折扣 */
const CACHE_WRITE_MULT = 1.25
const CACHE_READ_MULT = 0.1
/** Batches API 全项五折 */
const BATCH_MULT = 0.5

export interface TokenUsage {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

export const emptyUsage = (): TokenUsage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 })

export function priceOf(model: string, at = Date.now()): { input: number; output: number } {
  // 用户填了单价覆盖时优先，估算才跟得上服务商的实际价格
  if (config.ai.priceInputUsdM && config.ai.priceOutputUsdM) {
    return { input: config.ai.priceInputUsdM, output: config.ai.priceOutputUsdM }
  }
  const p = PRICES[model] ?? FALLBACK
  if (p.intro && at < p.intro.until) return { input: p.intro.input, output: p.intro.output }
  return { input: p.input, output: p.output }
}

/**
 * 估算一次调用的成本。
 * 缓存写入按 1.25×、命中按 0.1× 计 —— 不区分这两档的话，
 * 「服务端自动缓存生效」这种省了钱但看不见的情况也就看不出来了。
 */
export function estimateCost(
  model: string,
  u: TokenUsage,
  opts: { batch?: boolean; at?: number } = {},
): number {
  const { input, output } = priceOf(model, opts.at ?? Date.now())
  const perToken = (rate: number) => rate / 1_000_000
  const raw =
    u.input * perToken(input) +
    u.cacheWrite * perToken(input) * CACHE_WRITE_MULT +
    u.cacheRead * perToken(input) * CACHE_READ_MULT +
    u.output * perToken(output)
  return raw * (opts.batch ? BATCH_MULT : 1)
}

/**
 * OpenAI 兼容接口的 usage 对象 → 内部 TokenUsage。
 * 各兼容服务实现参差：prompt_tokens_details.cached_tokens 只有部分服务商给，
 * 缺失字段一律按 0，不让 null 传染成 NaN。
 */
export function toTokenUsage(u: {
  prompt_tokens?: number | null
  completion_tokens?: number | null
  prompt_tokens_details?: { cached_tokens?: number | null } | null
}): TokenUsage {
  return {
    input: u.prompt_tokens ?? 0,
    output: u.completion_tokens ?? 0,
    cacheWrite: 0,
    cacheRead: u.prompt_tokens_details?.cached_tokens ?? 0,
  }
}