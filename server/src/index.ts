import { serve } from '@hono/node-server'
import { createNodeWebSocket } from '@hono/node-ws'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { randomUUID } from 'node:crypto'

import { config } from './config.js'
import { ensureSchema } from './db/index.js'
import { keywordRoutes } from './routes/keywords.js'
import { searchRoutes, toResultDto } from './routes/search.js'
import { runSearch } from './pipeline/search.js'
import { startScheduler, startWorker } from './jobs/worker.js'
import { hub, type ClientMessage } from './ws/hub.js'
import { rank, dedupe } from './pipeline/rank.js'

ensureSchema()

const app = new Hono()
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

app.use('*', logger())
app.use('/api/*', cors({ origin: config.corsOrigin, credentials: true }))

const api = app
  .get('/api/health', (c) => c.json({ ok: true, ws: hub.size, at: Date.now() }))
  .route('/api/keywords', keywordRoutes)
  .route('/api', searchRoutes)

/**
 * WS 主通道。分阶段推送是这个产品体验的关键：
 * HN/掘金 ~500ms、Bing 2–4s、arXiv 可能 30s。等全部到齐再返回，
 * 用户会对着空屏幕干等十几秒。
 */
app.get(
  '/ws',
  upgradeWebSocket(() => {
    let conn: ReturnType<typeof hub.add> | null = null

    return {
      onOpen(_evt, ws) {
        conn = hub.add(ws)
      },

      async onMessage(evt) {
        if (!conn) return
        conn.alive = true
        conn.lastSeenAt = Date.now()

        let msg: ClientMessage
        try {
          msg = JSON.parse(String(evt.data)) as ClientMessage
        } catch {
          return
        }

        if (msg.type === 'ping') {
          hub.send(conn, { type: 'pong', t: Date.now() })
          return
        }

        if (msg.type === 'cancel') {
          conn.inflight.get(msg.requestId)?.abort()
          conn.inflight.delete(msg.requestId)
          return
        }

        if (msg.type === 'search') {
          const { requestId, q } = msg
          const ctrl = new AbortController()
          conn.inflight.set(requestId, ctrl)
          const c = conn

          try {
            const partials: Parameters<typeof rank>[0] = []

            const outcome = await runSearch({
              q,
              trigger: 'live',
              providerIds: msg.providers ?? null,
              signal: ctrl.signal,
              onPartial: (sourceId, results, stat) => {
                // 每源到达即推：先给用户看到东西，排序稍后再来
                partials.push(...dedupe(results))
                hub.send(c, {
                  type: 'search:partial',
                  requestId,
                  sourceId,
                  count: results.length,
                  results: results.slice(0, 20),
                })
                if (stat.status !== 'ok' && stat.status !== 'cached') {
                  hub.send(c, {
                    type: 'provider:status',
                    sourceId,
                    status: stat.status,
                    detail: stat.error,
                  })
                }
              },
            })

            // 全部到齐后推送去重 + 初排的最终列表
            hub.send(c, {
              type: 'search:ranked',
              requestId,
              runId: outcome.runId,
              results: outcome.results.map((r, i) => ({
                rank: i + 1,
                sourceId: r.sourceId,
                title: r.title,
                url: r.url,
                snippet: r.snippet ?? null,
                author: r.author ?? null,
                publishedAt: r.publishedAt ?? null,
                metrics: r.metrics ?? null,
                crossRefs: r.crossRefs,
                alsoFrom: r.alsoFrom,
                relevance: r.relevance,
                credibility: r.credibility,
                credibilityReasons: r.credibilityReasons,
                score: r.baseScore,
                aiStatus: 'pending',
              })),
            })
            hub.send(c, {
              type: 'search:done',
              requestId,
              runId: outcome.runId,
              stats: outcome.stats,
            })
          } catch (e) {
            hub.send(c, {
              type: 'search:error',
              requestId,
              message: e instanceof Error ? e.message : String(e),
            })
          } finally {
            c.inflight.delete(requestId)
          }
        }
      },

      onClose() {
        if (conn) hub.remove(conn)
        conn = null
      },

      onError() {
        if (conn) hub.remove(conn)
        conn = null
      },
    }
  }),
)

const heartbeat = setInterval(() => hub.heartbeat(), 30_000)
const stopWorker = startWorker()
const stopScheduler = startScheduler()

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`[server] http://localhost:${info.port}  ws://localhost:${info.port}/ws`)
})
injectWebSocket(server)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    console.log(`\n[server] 收到 ${sig}，正在关闭…`)
    clearInterval(heartbeat)
    stopWorker()
    stopScheduler()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  })
}

export type AppType = typeof api
export { app, toResultDto, randomUUID }
