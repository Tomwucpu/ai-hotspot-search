import { z } from 'zod'

/**
 * structured output 的 JSON Schema 与对应的 zod 校验器。
 *
 * 为什么手写 JSON Schema 而不用 zodOutputFormat()：
 *  1. 同一份 schema 要同时喂给 messages.create()、messages.stream() 和 Batches API，
 *     手写常量三处完全一致，不会因为 helper 只覆盖其中一条路径而分叉；
 *  2. 校验放在我们这边，模型返回不合规时可以「丢掉这一条、保住其余」，
 *     而不是整次调用抛异常 —— 花了钱的结果不该因为一条脏数据全丢。
 *
 * schema 必须落在 structured output 支持的子集内：所有对象都要
 * additionalProperties:false、所有字段都要进 required、不支持 minimum/maxLength
 * 这类数值与长度约束（所以取值范围只能写在 description 里，再由我们钳位）。
 */

// ── Query Expansion ──────────────────────────────────────────────────────

export const EXPANSION_SCHEMA = {
  type: 'object',
  properties: {
    zh: {
      type: 'array',
      items: { type: 'string' },
      description: '中文检索词，1-3 个，按推荐度降序。原词若本身是中文应包含在内。',
    },
    en: {
      type: 'array',
      items: { type: 'string' },
      description: '英文检索词，1-3 个，按推荐度降序。用于英文信息源。',
    },
    intent: {
      type: 'string',
      enum: ['product', 'paper', 'company', 'policy', 'person', 'event', 'other'],
      description: '查询意图分类。',
    },
    language: {
      type: 'string',
      enum: ['zh', 'en', 'mixed'],
      description: '原始查询本身的语种。',
    },
  },
  required: ['zh', 'en', 'intent', 'language'],
  additionalProperties: false,
} as const

export const expansionSchema = z.object({
  zh: z.array(z.string().min(1)).max(5),
  en: z.array(z.string().min(1)).max(5),
  intent: z.enum(['product', 'paper', 'company', 'policy', 'person', 'event', 'other']),
  language: z.enum(['zh', 'en', 'mixed']),
})
export type ExpansionPayload = z.infer<typeof expansionSchema>

// ── 批量评估 ─────────────────────────────────────────────────────────────

export const EVALUATION_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      description: '与输入条目一一对应，不要遗漏、不要新增。',
      items: {
        type: 'object',
        properties: {
          idx: { type: 'integer', description: '输入条目的编号，原样回填。' },
          relevance: {
            type: 'integer',
            description: '与查询意图的相关度，0-100 的整数。完全不相干给 0。',
          },
          importance: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low'],
            description: '重要性分级。',
          },
          credibility: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
            description: '可信度参考分级（不是事实核查）。',
          },
          credibilityReasons: {
            type: 'array',
            items: { type: 'string' },
            description: '可信度依据，1-3 条，每条一个短句。必须给依据，不能只给结论。',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '主题标签，0-4 个，简短名词。',
          },
        },
        required: ['idx', 'relevance', 'importance', 'credibility', 'credibilityReasons', 'tags'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
} as const

export const evaluationItemSchema = z.object({
  idx: z.number().int(),
  // 模型偶尔会给出 0-100 之外的值；钳位而不是判失败，一条越界不该拖垮整批
  relevance: z.number().transform((n) => Math.max(0, Math.min(100, Math.round(n)))),
  importance: z.enum(['critical', 'high', 'medium', 'low']),
  credibility: z.enum(['high', 'medium', 'low']),
  credibilityReasons: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
})
export const evaluationSchema = z.object({ items: z.array(evaluationItemSchema) })
export type EvaluationItem = z.infer<typeof evaluationItemSchema>

// ── 智能摘要 ─────────────────────────────────────────────────────────────

/**
 * overview 放在第一个字段是刻意的：structured output 按 properties 顺序生成，
 * 它先出来，前端才能在整个 JSON 生成完之前就开始逐字显示。
 */
export const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    overview: {
      type: 'string',
      description: '3-5 句话概述该关键词最近发生了什么。直接陈述事实，不要寒暄与免责声明。',
    },
    themes: {
      type: 'array',
      description: '2-5 个主题。',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '主题标题，一个短语。' },
          detail: { type: 'string', description: '主题说明，1-3 句。' },
          refs: {
            type: 'array',
            items: { type: 'integer' },
            description: '支撑该主题的条目编号，取自输入列表。',
          },
        },
        required: ['title', 'detail', 'refs'],
        additionalProperties: false,
      },
    },
    timeline: {
      type: 'array',
      description: '时间线。材料不足以构建时间线时返回空数组，不要编造日期。',
      items: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD 或 YYYY-MM。' },
          event: { type: 'string', description: '当天发生的事，一句话。' },
        },
        required: ['date', 'event'],
        additionalProperties: false,
      },
    },
    relatedQueries: {
      type: 'array',
      items: { type: 'string' },
      description: '3-5 个值得继续查的相关关键词。',
    },
  },
  required: ['overview', 'themes', 'timeline', 'relatedQueries'],
  additionalProperties: false,
} as const

export const summarySchema = z.object({
  overview: z.string(),
  themes: z
    .array(z.object({ title: z.string(), detail: z.string(), refs: z.array(z.number().int()).default([]) }))
    .default([]),
  timeline: z.array(z.object({ date: z.string(), event: z.string() })).default([]),
  relatedQueries: z.array(z.string()).default([]),
})
export type SummaryPayload = z.infer<typeof summarySchema>
