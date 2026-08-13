/**
 * 最先加载 .env（server/.env，与启动目录无关）。
 * dotenv 不覆盖已存在的环境变量：系统级/命令行 export 的优先级更高。
 */
import { config as loadEnv } from 'dotenv'
import { resolve } from 'node:path'

loadEnv({ path: resolve(import.meta.dirname, '../.env') })

const num = (v: string | undefined, d: number) => (v ? Number(v) : d)

export const config = {
  port: num(process.env.PORT, 8787),
  dbPath: process.env.DB_PATH ?? resolve(process.cwd(), 'data.sqlite'),

  /** 单次 fan-out 里每个源的硬超时；超时源被跳过，不拖垮整次查询 */
  providerTimeoutMs: num(process.env.PROVIDER_TIMEOUT_MS, 12_000),

  /**
   * 整次 fan-out 的截止时间。到点仍未返回的源一律放弃并 abort。
   * 没有这道闸，一个慢源（如 arXiv 实测 30s+）会把整次查询拖到一分钟以上。
   */
  fanoutDeadlineMs: num(process.env.FANOUT_DEADLINE_MS, 20_000),

  /** 缓存 TTL：API 源变动快、成本低；慢/受限源缓存更久 */
  cacheTtlApiMs: num(process.env.CACHE_TTL_API_MS, 30 * 60_000),
  cacheTtlScrapeMs: num(process.env.CACHE_TTL_SCRAPE_MS, 2 * 60 * 60_000),

  /** 熔断：连续失败达阈值后停用一段时间 */
  circuitFailThreshold: num(process.env.CIRCUIT_FAIL_THRESHOLD, 3),
  circuitOpenMs: num(process.env.CIRCUIT_OPEN_MS, 30 * 60_000),
  /** 连续返回 0 条达此值 → 判定解析器可能静默失效 */
  zeroStreakAlert: num(process.env.ZERO_STREAK_ALERT, 3),

  /** 调度最小间隔：更短显著抬高封禁风险 */
  minIntervalMinutes: num(process.env.MIN_INTERVAL_MINUTES, 30),

  workerPollMs: num(process.env.WORKER_POLL_MS, 1_000),
  workerConcurrency: num(process.env.WORKER_CONCURRENCY, 2),
  schedulerTickMs: num(process.env.SCHEDULER_TICK_MS, 60_000),
  /** WS 断线补偿只保留近期增量事件；单人自用 7 天足够覆盖常见离线窗口。 */
  keywordUpdateRetentionMs: num(process.env.KEYWORD_UPDATE_RETENTION_MS, 7 * 24 * 60 * 60_000),
  keywordReplayLimit: num(process.env.KEYWORD_REPLAY_LIMIT, 100),

  /**
   * AI 分析服务（M2，AI 厂商无关化修订）。
   *
   * 接口是 OpenAI 兼容格式：AI_BASE_URL（请求地址）+ AI_API_KEY + AI_MODEL（模型 id）
   * 三件套，任一为空即视为未配置，整条链路降级为「聚合列表 + 规则排序」。
   * 三个阶段默认共用一个 AI_MODEL，各自仍可单独覆盖。
   */
  ai: {
    /** 总开关。置 false 后整条 AI 链路降级为「聚合列表 + 规则排序」，产品仍可用 */
    enabled: process.env.AI_ENABLED !== 'false',

    /**
     * OpenAI 兼容三件套（必填）。
     * 例：baseUrl 填 https://api.openai.com/v1 或各类中转站的 /v1 地址。
     */
    baseUrl: process.env.AI_BASE_URL ?? '',
    apiKey: process.env.AI_API_KEY ?? '',
    model: process.env.AI_MODEL ?? '',

    /** 三段模型覆盖链：不单独设就全部用 AI_MODEL */
    expandModel: process.env.AI_EXPAND_MODEL ?? process.env.AI_MODEL ?? '',
    evalModel: process.env.AI_EVAL_MODEL ?? process.env.AI_MODEL ?? '',
    summaryModel: process.env.AI_SUMMARY_MODEL ?? process.env.AI_MODEL ?? '',

    /**
     * 结构化输出的请求方式：
     * - auto（默认）：先发 response_format 的 json_schema；被服务商拒（400/422，
     *   不少兼容服务只支持 json_object）就自动改用 json_object 并记住，
     *   不会每次调用都白浪费一次被拒的请求。
     * - json_schema / json_object：强制指定，不做降级试探。
     */
    jsonMode: (process.env.AI_JSON_MODE ?? 'auto') as 'auto' | 'json_schema' | 'json_object',

    /**
     * 推理模型（DeepSeek V4 系 / OpenAI o 系）的思考强度。设置了才会发
     * reasoning_effort 字段；思考会吃掉一部分 max_tokens，建议配 low。
     * 非推理模型不要设 —— 部分服务商（如 OpenAI）对非推理模型传该字段会 400。
     */
    reasoningEffort: process.env.AI_REASONING_EFFORT ?? '',

    /**
     * 请求 User-Agent。部分中转站 WAF 会拦截 openai SDK 的默认 UA
     * （OpenAI/JS …），返回 403 "Your request was blocked"。
     * 设了才覆盖（传给 defaultHeaders），不设则保持 SDK 默认，不影响其它服务商。
     */
    userAgent: process.env.AI_USER_AGENT ?? '',

    /** 同一关键词的扩展结果长期有效，绝大多数查询不产生这次调用 */
    expansionTtlMs: num(process.env.AI_EXPANSION_TTL_MS, 7 * 24 * 60 * 60_000),
    /** AI 结果随 run 落库，TTL 内同关键词直接复用，不重复付钱 */
    reuseTtlMs: num(process.env.AI_REUSE_TTL_MS, 6 * 60 * 60_000),

    /** 批量评估条数。30 条一次调用 vs 逐条调用，成本差 30 倍 */
    evalTopN: num(process.env.AI_EVAL_TOP_N, 30),
    summaryTopN: num(process.env.AI_SUMMARY_TOP_N, 20),

    /** 每日成本上限（美元）。超限熔断 → 降级为规则排序，不是报错 */
    dailyBudgetUsd: Number(process.env.AI_DAILY_BUDGET_USD ?? 2),

    requestTimeoutMs: num(process.env.AI_TIMEOUT_MS, 90_000),
    maxRetries: num(process.env.AI_MAX_RETRIES, 2),

    /**
     * 成本估算单价覆盖（美元/百万 token）。各家兼容服务的价格差异很大，
     * 预算熔断是按估算走的，建议按服务商实际单价填；不填则查 PRICES 表，
     * 查不到按默认档估。
     */
    priceInputUsdM: Number(process.env.AI_PRICE_INPUT_USD_M ?? 0) || null,
    priceOutputUsdM: Number(process.env.AI_PRICE_OUTPUT_USD_M ?? 0) || null,

    /**
     * 定时任务走文件式 Batches API：攒一批上传 JSONL，成本减半，最长 24h 返回。
     * 服务商不支持时（400/403/404/405 等）自动降级为逐条实时调用，任务不会丢。
     */
    batchEnabled: process.env.AI_BATCH_ENABLED !== 'false',
    batchFlushMs: num(process.env.AI_BATCH_FLUSH_MS, 5 * 60_000),
    batchPollMs: num(process.env.AI_BATCH_POLL_MS, 60_000),
    /** 超过这个时长仍未结束的批次判定为失败，避免 pending 永远挂着 */
    batchMaxAgeMs: num(process.env.AI_BATCH_MAX_AGE_MS, 26 * 60 * 60_000),
  },

  /**
   * 综合分权重。AI 到达前 relevance/importance/credibility 用规则兜底，
   * 到达后只替换这三个分量，freshness/engagement 原样复用。
   */
  scoreWeights: {
    relevance: 0.3,
    importance: 0.25,
    freshness: 0.2,
    engagement: 0.15,
    credibility: 0.1,
  },
  /** 时效衰减半衰期 */
  freshnessHalfLifeHours: num(process.env.FRESHNESS_HALFLIFE_H, 48),

  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  /** 生产容器由同一进程托管 Vite 构建产物；开发环境仍由 Vite dev server 代理。 */
  webDistPath: process.env.WEB_DIST_PATH ?? '',
} as const
