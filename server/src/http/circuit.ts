import { sql, now } from '../db/index.js'
import { config } from '../config.js'

export interface HealthRow {
  source_id: string
  last_ok_at: number | null
  last_fail_at: number | null
  fail_count: number
  circuit_open_until: number | null
  last_result_count: number | null
  zero_streak: number
  last_error: string | null
}

const upsert = () =>
  sql(`INSERT INTO provider_health (source_id) VALUES (?) ON CONFLICT(source_id) DO NOTHING`)

/**
 * 熔断器 + 静默失效检测。
 *
 * 两种失败要分开处理：
 *  - 抛错/超时 → fail_count++，达阈值开闸
 *  - 返回 0 条但不报错 → zero_streak++。这是解析器改版时最常见的表现，
 *    不会抛异常，只会安静地返回空数组。连续 N 次为 0 就必须告警。
 */
export const circuit = {
  isOpen(sourceId: string): boolean {
    const row = sql<{ circuit_open_until: number | null }>(
      `SELECT circuit_open_until FROM provider_health WHERE source_id = ?`,
    ).get(sourceId)
    return !!row?.circuit_open_until && row.circuit_open_until > now()
  },

  openUntil(sourceId: string): number | null {
    const row = sql<{ circuit_open_until: number | null }>(
      `SELECT circuit_open_until FROM provider_health WHERE source_id = ?`,
    ).get(sourceId)
    const until = row?.circuit_open_until ?? null
    return until && until > now() ? until : null
  },

  recordSuccess(sourceId: string, resultCount: number): void {
    upsert().run(sourceId)
    sql(
      `UPDATE provider_health
          SET last_ok_at = ?, fail_count = 0, circuit_open_until = NULL,
              last_result_count = ?, last_error = NULL,
              zero_streak = CASE WHEN ? = 0 THEN zero_streak + 1 ELSE 0 END
        WHERE source_id = ?`,
    ).run(now(), resultCount, resultCount, sourceId)

    if (resultCount === 0) {
      const row = sql<{ zero_streak: number }>(
        `SELECT zero_streak FROM provider_health WHERE source_id = ?`,
      ).get(sourceId)
      if ((row?.zero_streak ?? 0) >= config.zeroStreakAlert) {
        console.error(
          `[circuit] ${sourceId} 连续 ${row!.zero_streak} 次返回 0 条 —— 解析器很可能已静默失效，请核对上游结构`,
        )
      }
    }
  },

  recordFailure(sourceId: string, error: unknown): void {
    upsert().run(sourceId)
    const msg = error instanceof Error ? error.message : String(error)
    sql(
      `UPDATE provider_health
          SET last_fail_at = ?, fail_count = fail_count + 1, last_error = ?
        WHERE source_id = ?`,
    ).run(now(), msg.slice(0, 500), sourceId)

    const row = sql<{ fail_count: number }>(
      `SELECT fail_count FROM provider_health WHERE source_id = ?`,
    ).get(sourceId)

    if ((row?.fail_count ?? 0) >= config.circuitFailThreshold) {
      const until = now() + config.circuitOpenMs
      sql(`UPDATE provider_health SET circuit_open_until = ? WHERE source_id = ?`).run(until, sourceId)
      console.warn(
        `[circuit] ${sourceId} 连续失败 ${row!.fail_count} 次，熔断至 ${new Date(until).toISOString()}`,
      )
    }
  },

  all(): HealthRow[] {
    return sql<HealthRow>(`SELECT * FROM provider_health ORDER BY source_id`).all()
  },

  reset(sourceId: string): void {
    sql(
      `UPDATE provider_health SET fail_count = 0, circuit_open_until = NULL, zero_streak = 0 WHERE source_id = ?`,
    ).run(sourceId)
  },
}
