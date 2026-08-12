import { resolve } from 'node:path'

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

  /** 综合分权重。M1 无 AI，relevance/importance/credibility 分量按规则兜底。 */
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
} as const
