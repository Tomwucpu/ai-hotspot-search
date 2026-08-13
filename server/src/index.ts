import { serve } from '@hono/node-server'
import { createNodeWebSocket } from '@hono/node-ws'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { randomUUID } from 'node:crypto'
import { serveStatic } from '@hono/node-server/serve-static'
import { existsSync } from 'node:fs'

import { config } from './config.js'
import { ensureSchema } from './db/index.js'
import { keywordRoutes } from './routes/keywords.js'
import { searchRoutes } from './routes/search.js'
import { usageRoutes } from './routes/usage.js'
import { runSearch } from './pipeline/search.js'
import { toResultDto } from './pipeline/dto.js'
import { analyzeRun } from './ai/analyze.js'
import { startBatchRunner } from './ai/batch.js'
import { startScheduler, startWorker } from './jobs/worker.js'
import { hub, type ClientMessage } from './ws/hub.js'
import { detectLanguage } from './lib/text.js'
import { currentKeywordUpdateCursor, keywordUpdatesSince } from './services/keywordUpdates.js'

ensureSchema()

const app = new Hono()
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

app.use('*', logger())
app.use('/api/*', cors({ origin: config.corsOrigin, credentials: true }))

const api = app
  .get('/api/health', (c) => c.json({ ok: true, ws: hub.size, at: Date.now() }))
  .route('/api/keywords', keywordRoutes)
  .route('/api', searchRoutes)
  .route('/api', usageRoutes)

/**
 * WS 主通道。分阶段推送是这个产品体验的关键：
 * HN/掘金 ~500ms、Bing 2–4s、arXiv 可能 30s，AI 评估再加几秒，摘要还要十几秒。
 * 等全部到齐再返回，用户会对着空屏幕干等半分钟。
 */
app.get(
  '/ws',
  upgradeWebSocket((c) => {
    let conn: ReturnType<typeof hub.add> | null = null
    const rawLastSeenAt = c.req.query('lastSeenAt')
    const parsedLastSeenAt = rawLastSeenAt === undefined ? null : Number(rawLastSeenAt)
    const lastSeenAt =
      parsedLastSeenAt !== null && Number.isFinite(parsedLastSeenAt) && parsedLastSeenAt >= 0
        ? parsedLastSeenAt
        : null

    return {
      onOpen(_evt, ws) {
        const currentCursor = currentKeywordUpdateCursor()
        // lastSeenAt 来自浏览器存储，若被损坏成未来时间会永久跳过后续事件，必须钳到服务端游标。
        const safeLastSeenAt = lastSeenAt === null ? null : Math.min(lastSeenAt, currentCursor)
        conn = hub.add(ws, safeLastSeenAt)
        let replayCursor = safeLastSeenAt ?? currentCursor
        let replayed = 0
        if (safeLastSeenAt !== null) {
          const batchSize = Math.max(1, config.keywordReplayLimit)
          while (true) {
            const missed = keywordUpdatesSince(replayCursor, batchSize)
            for (const event of missed) hub.send(conn, event)
            replayed += missed.length
            const latest = missed.at(-1)
            if (!latest || missed.length < batchSize) break
            replayCursor = latest.createdAt
          }
        }
        conn.lastSeenAt = replayCursor
        hub.send(conn, {
          type: 'connection:ready',
          serverTime: Date.now(),
          lastSeenAt: replayCursor,
          replayed,
        })
      },

      async onMessage(evt) {
        if (!conn) return
        conn.alive = true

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

        if (msg.type === 'pong') return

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
            const outcome = await runSearch({
              q,
              trigger: 'live',
              providerIds: msg.providers ?? null,
              signal: ctrl.signal,
              onExpanded: (e) => {
                // 各源实际搜的是扩展词，用户有权看到。中文词搜 HN 零命中这类问题，
                // 不把派发词露出来根本没法自查。
                hub.send(c, {
                  type: 'search:expanded',
                  requestId,
                  zh: e.zh,
                  en: e.en,
                  intent: e.intent,
                  origin: e.origin,
                })
              },
              onPartial: (sourceId, results, stat) => {
                // 每源到达即推：先给用户看到东西，排序稍后再来
                hub.send(c, {
                  type: 'search:partial',
                  requestId,
                  sourceId,
                  count: results.length,
                  results: results.slice(0, 20).map((r) => ({
                    ...r,
                    language: detectLanguage(`${r.title}\n${r.snippet ?? ''}`),
                    createdAt: Date.now(),
                  })),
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

            /**
             * 抓取阶段到此结束，先把去重 + 初排的完整列表推出去。
             * 前端在这一刻就可以停掉「抓取中」并开始阅读，AI 的部分随后原地补上。
             */
            hub.send(c, {
              type: 'search:ranked',
              requestId,
              runId: outcome.runId,
              stats: outcome.stats,
              results: outcome.results.map((r, i) => ({
                id: r.rowId ?? null,
                runId: outcome.runId,
                rank: i + 1,
                sourceId: r.sourceId,
                title: r.title,
                url: r.url,
                snippet: r.snippet ?? null,
                author: r.author ?? null,
                publishedAt: r.publishedAt ?? null,
                discoveredAt: r.discoveredAt ?? null,
                metrics: r.metrics ?? null,
                crossRefs: r.crossRefs,
                alsoFrom: r.alsoFrom,
                relevance: r.relevance,
                importance: null,
                credibility: r.credibility,
                credibilityReasons: r.credibilityReasons,
                tags: [],
                language: detectLanguage(`${r.title}\n${r.snippet ?? ''}`),
                heatScore: r.heatScore,
                score: r.baseScore,
                aiStatus: 'pending',
                isNew: !!r.isNew,
                createdAt: Date.now(),
              })),
            })

            // AI 阶段。全程不抛异常（analyzeRun 内部消化），失败只是少了 AI 分量。
            await analyzeRun({
              runId: outcome.runId,
              query: q,
              keywordNorm: outcome.keywordNorm,
              intent: outcome.expansion.intent,
              signal: ctrl.signal,
              hooks: {
                onUnavailable: (reason, text) =>
                  hub.send(c, { type: 'ai:status', requestId, available: false, reason, text }),
                onScored: (rows) =>
                  hub.send(c, {
                    type: 'search:scored',
                    requestId,
                    runId: outcome.runId,
                    results: rows.map(toResultDto),
                  }),
                onSummaryDelta: (delta) =>
                  hub.send(c, { type: 'search:summary', requestId, delta }),
                onSummary: (summary, reused) =>
                  hub.send(c, { type: 'search:summary:done', requestId, summary, reused }),
                onError: (stage, message) =>
                  hub.send(c, {
                    type: 'ai:status',
                    requestId,
                    available: false,
                    reason: stage,
                    text: `AI ${stage === 'evaluate' ? '评估' : '摘要'}失败：${message}`,
                  }),
              },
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

if (config.webDistPath && existsSync(config.webDistPath)) {
  app.use('/assets/*', serveStatic({ root: config.webDistPath }))
  app.get('/favicon.ico', serveStatic({ path: `${config.webDistPath}/favicon.ico` }))
  app.get('*', serveStatic({ path: `${config.webDistPath}/index.html` }))
}

const heartbeat = setInterval(() => hub.heartbeat(), 30_000)
const stopWorker = startWorker()
const stopScheduler = startScheduler()
const stopBatch = startBatchRunner()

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
    stopBatch()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  })
}

export type AppType = typeof api
export { app, toResultDto, randomUUID }
