import { config } from '../config.js'
import { sql, now } from '../db/index.js'
import { queue, type Job } from './queue.js'
import { runSearch } from '../pipeline/search.js'
import { rateLimiter } from '../http/rateLimiter.js'
import { hub } from '../ws/hub.js'

export interface KeywordRunPayload {
  keywordId: number
  text: string
  providers?: string[] | null
  trigger: 'scheduled' | 'manual'
}

type Handler = (payload: unknown, job: Job) => Promise<void>

const handlers: Record<string, Handler> = {
  'keyword:run': async (raw) => {
    const p = raw as KeywordRunPayload
    const kw = sql<{ id: number; text: string; notify: number; deleted_at: number | null }>(
      `SELECT id, text, notify, deleted_at FROM keywords WHERE id = ?`,
    ).get(p.keywordId)
    // 任务排队期间关键词可能被删掉了
    if (!kw || kw.deleted_at) return

    const outcome = await runSearch({
      q: p.text,
      trigger: p.trigger,
      providerIds: p.providers,
      keywordId: p.keywordId,
    })

    // 无新增就不推送 —— 每 30 分钟重推全量会直接把用户逼到关掉这个功能
    if (outcome.newCount > 0 && kw.notify) {
      hub.broadcast({
        type: 'keyword:update',
        keywordId: p.keywordId,
        keywordText: kw.text,
        newCount: outcome.newCount,
        topItems: outcome.results
          .filter((r) => (r as { isNew?: boolean }).isNew)
          .slice(0, 3)
          .map((r) => ({ title: r.title, url: r.url, sourceId: r.sourceId })),
      })
    }
    console.log(
      `[worker] 关键词「${p.text}」抓取完成：${outcome.results.length} 条，新增 ${outcome.newCount}`,
    )
  },
}

/** 单进程内跑 N 个消费循环。SQLite 的事务领取保证不会重复消费。 */
export function startWorker(): () => void {
  let stopped = false
  const workerId = queue.newWorkerId()

  queue.recoverStale()

  const loop = async (slot: number) => {
    while (!stopped) {
      let job: Job | null = null
      try {
        job = queue.claim(`${workerId}-${slot}`)
        if (!job) {
          await sleep(config.workerPollMs)
          continue
        }
        const handler = handlers[job.type]
        if (!handler) throw new Error(`未知任务类型：${job.type}`)
        await handler(JSON.parse(job.payload), job)
        queue.complete(job.id)
      } catch (e) {
        if (job) queue.fail(job, e)
        else {
          console.error('[worker] 领取任务出错', e)
          await sleep(config.workerPollMs)
        }
      }
    }
  }

  for (let i = 0; i < config.workerConcurrency; i++) void loop(i)

  const sweeper = setInterval(() => {
    rateLimiter.sweep()
    queue.recoverStale()
  }, 60_000)

  console.log(`[worker] 启动，${config.workerConcurrency} 个消费槽`)
  return () => {
    stopped = true
    clearInterval(sweeper)
  }
}

/**
 * 调度器：每分钟扫一次到期关键词并入队。
 * 扫描走部分索引 ix_keywords_due，停用与软删的行根本不在索引里。
 */
export function startScheduler(): () => void {
  const tick = () => {
    const due = sql<{ id: number; text: string; providers: string | null; interval_minutes: number }>(
      `SELECT id, text, providers, interval_minutes FROM keywords
        WHERE enabled = 1 AND deleted_at IS NULL
          AND next_run_at IS NOT NULL AND next_run_at <= ?`,
    ).all(now())

    for (const kw of due) {
      // dedup_key 保证同一关键词不会因为调度抖动被重复排队
      queue.enqueue(
        'keyword:run',
        {
          keywordId: kw.id,
          text: kw.text,
          providers: kw.providers ? (JSON.parse(kw.providers) as string[]) : null,
          trigger: 'scheduled',
        } satisfies KeywordRunPayload,
        { dedupKey: `keyword:${kw.id}` },
      )
      // 立刻推进 next_run_at，避免任务还没跑完就被下一轮再次扫到
      sql(`UPDATE keywords SET next_run_at = ? WHERE id = ?`).run(
        now() + kw.interval_minutes * 60_000,
        kw.id,
      )
    }
    if (due.length) console.log(`[scheduler] 入队 ${due.length} 个到期关键词`)
  }

  tick()
  const timer = setInterval(tick, config.schedulerTickMs)
  console.log('[scheduler] 启动')
  return () => clearInterval(timer)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
