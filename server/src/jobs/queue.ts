import { sql, tx, now } from '../db/index.js'
import { randomUUID } from 'node:crypto'

export interface Job {
  id: number
  type: string
  payload: string
  attempts: number
  max_attempts: number
}

export interface EnqueueOpts {
  runAt?: number
  /** 同 key 的 pending/running 任务只保留一条 —— 避免同一关键词被重复排队 */
  dedupKey?: string
  maxAttempts?: number
}

/**
 * SQLite 任务队列，替代裸 node-cron。
 * 换来三件 cron 给不了的事：失败重试（指数退避）、进程崩溃后恢复、
 * 以及幂等（同一关键词不会因为调度抖动被抓两次、AI 的钱付两次）。
 */
export const queue = {
  enqueue(type: string, payload: unknown, opts: EnqueueOpts = {}): number | null {
    const { runAt = now(), dedupKey, maxAttempts = 3 } = opts
    try {
      const r = sql(
        `INSERT INTO jobs (type, payload, dedup_key, run_at, max_attempts, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(type, JSON.stringify(payload), dedupKey ?? null, runAt, maxAttempts, now(), now())
      return r.lastInsertRowid
    } catch (e) {
      // 唯一索引冲突 = 已有同 key 任务在排队，属于预期行为
      if (e instanceof Error && /UNIQUE|constraint/i.test(e.message)) return null
      throw e
    }
  },

  /** 原子领取一条到期任务。事务内 SELECT + UPDATE，多 worker 也不会重复领取。 */
  claim(workerId: string): Job | null {
    return tx(() => {
      const job = sql<Job>(
        `SELECT id, type, payload, attempts, max_attempts FROM jobs
          WHERE status = 'pending' AND run_at <= ?
          ORDER BY run_at LIMIT 1`,
      ).get(now())
      if (!job) return null

      sql(
        `UPDATE jobs SET status='running', locked_at=?, locked_by=?, attempts=attempts+1, updated_at=?
          WHERE id = ?`,
      ).run(now(), workerId, now(), job.id)
      return { ...job, attempts: job.attempts + 1 }
    })
  },

  complete(id: number): void {
    // dedup_key 置空，让同一关键词下次还能重新入队
    sql(`UPDATE jobs SET status='done', dedup_key=NULL, updated_at=? WHERE id = ?`).run(now(), id)
  },

  fail(job: Job, error: unknown): void {
    const msg = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    if (job.attempts >= job.max_attempts) {
      sql(`UPDATE jobs SET status='failed', dedup_key=NULL, last_error=?, updated_at=? WHERE id=?`).run(
        msg,
        now(),
        job.id,
      )
      console.error(`[jobs] #${job.id} ${job.type} 重试 ${job.attempts} 次后放弃：${msg}`)
      return
    }
    // 指数退避：30s → 2min → 8min
    const delay = 30_000 * 4 ** (job.attempts - 1)
    sql(
      `UPDATE jobs SET status='pending', locked_at=NULL, locked_by=NULL, run_at=?, last_error=?, updated_at=?
        WHERE id = ?`,
    ).run(now() + delay, msg, now(), job.id)
    console.warn(`[jobs] #${job.id} ${job.type} 第 ${job.attempts} 次失败，${delay / 1000}s 后重试`)
  },

  /**
   * 崩溃恢复：进程被杀时 running 的任务会永远卡住，启动时把超时的放回队列。
   * 这正是裸 cron 做不到、必须要有任务表的原因。
   */
  recoverStale(staleMs = 10 * 60_000): number {
    const r = sql(
      `UPDATE jobs SET status='pending', locked_at=NULL, locked_by=NULL, updated_at=?
        WHERE status='running' AND locked_at < ?`,
    ).run(now(), now() - staleMs)
    if (r.changes) console.warn(`[jobs] 回收 ${r.changes} 条僵死任务`)
    return r.changes
  },

  stats(): { status: string; n: number }[] {
    return sql<{ status: string; n: number }>(
      `SELECT status, count(*) AS n FROM jobs GROUP BY status`,
    ).all()
  },

  newWorkerId: () => randomUUID().slice(0, 8),
}
