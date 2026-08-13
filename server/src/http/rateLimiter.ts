import { sql, tx, now } from '../db/index.js'

/**
 * 全局令牌桶（按源独立配额，分钟窗口，落库以便重启后仍然生效）。
 *
 * 关键设计：配额耗尽时**不排队**。排队会把压力堆到下一分钟，还让用户干等；
 * 直接拒绝，调用方降级到过期缓存并经 WS 告知前端。
 */
export class RateLimiter {
  constructor(private readonly quotas: Record<string, number>) {}

  private quota(sourceId: string): number {
    return this.quotas[sourceId] ?? 30
  }

  /** 尝试占用一个令牌。返回 false 表示本窗口配额已满。 */
  tryAcquire(sourceId: string): boolean {
    const windowStart = Math.floor(now() / 60_000) * 60_000
    const limit = this.quota(sourceId)

    return tx(() => {
      const row = sql<{ count: number }>(
        `SELECT count FROM rate_limits WHERE source_id = ? AND window_start = ?`,
      ).get(sourceId, windowStart)

      if ((row?.count ?? 0) >= limit) return false

      sql(
        `INSERT INTO rate_limits (source_id, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(source_id, window_start) DO UPDATE SET count = count + 1`,
      ).run(sourceId, windowStart)
      return true
    })
  }

  /** 清理两分钟前的窗口，防止表无限增长 */
  sweep(): void {
    sql(`DELETE FROM rate_limits WHERE window_start < ?`).run(now() - 120_000)
  }

  remaining(sourceId: string): number {
    const windowStart = Math.floor(now() / 60_000) * 60_000
    const row = sql<{ count: number }>(
      `SELECT count FROM rate_limits WHERE source_id = ? AND window_start = ?`,
    ).get(sourceId, windowStart)
    return Math.max(0, this.quota(sourceId) - (row?.count ?? 0))
  }
}

/** 每分钟配额。受限源给得保守，稳定 API 源可以放宽。 */
export const rateLimiter = new RateLimiter({
  bing: 10,
  hackernews: 60,
  juejin: 30,
  arxiv: 15,
  bilibili: 10,
  '36kr': 15,
  weibo: 6,
})
