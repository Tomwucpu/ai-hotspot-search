import type { WSContext } from 'hono/ws'
import type { RawResult } from '../providers/types.js'
import type { TextLanguage } from '../lib/text.js'
import type { KeywordUpdateEvent } from '../services/keywordUpdates.js'

/**
 * server → client 消息。
 *
 * 与 PLAN 第五节的协议一致，M2 补了三条：
 *  - `search:scored`  —— AI 评分到达后的重排列表。PLAN 把它归在 `search:ranked` 下，
 *    但架构图里「初排」与「重排」是两个独立的推送点，合成一条前端就分不清
 *    收到的是规则分还是 AI 分，也就没法决定要不要显示骨架屏。
 *  - `search:summary:done` —— themes/timeline 这些结构化字段没法按 token 流式给。
 *  - `ai:status` —— 降级要让用户知道，否则「怎么没有 AI 评分」无从解释。
 */
export type ServerMessage =
  | { type: 'search:expanded'; requestId: string; zh: string[]; en: string[]; intent: string; origin: string }
  | {
      type: 'search:partial'
      requestId: string
      sourceId: string
      count: number
      results: Array<RawResult & { language: TextLanguage; createdAt: number }>
    }
  | { type: 'search:ranked'; requestId: string; runId: number; results: unknown[]; stats: unknown }
  | { type: 'search:scored'; requestId: string; runId: number; results: unknown[] }
  | { type: 'search:summary'; requestId: string; delta: string }
  | { type: 'search:summary:done'; requestId: string; summary: unknown; reused: boolean }
  | { type: 'search:done'; requestId: string; runId: number; stats: unknown }
  | { type: 'search:error'; requestId: string; message: string }
  | { type: 'ai:status'; requestId?: string; available: boolean; reason?: string; text?: string }
  | { type: 'provider:status'; sourceId: string; status: string; detail?: string }
  | KeywordUpdateEvent
  | { type: 'connection:ready'; serverTime: number; lastSeenAt: number; replayed: number }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number }

export type ClientMessage =
  | { type: 'search'; requestId: string; q: string; providers?: string[] }
  | { type: 'cancel'; requestId: string }
  | { type: 'ping' }
  | { type: 'pong'; t?: number }

interface Conn {
  ws: WSContext
  alive: boolean
  /** 该连接进行中的查询 → AbortController，支持 cancel */
  inflight: Map<string, AbortController>
  /** 客户端确认收到的最后一条增量通知时间，用于断线补偿。 */
  lastSeenAt: number | null
}

/**
 * WS 连接中心。
 * 保持极简：M1 单人自用，无需按用户路由；广播即可。
 * 多用户时在 Conn 上加 userId 并在 broadcast 里过滤。
 */
class WsHub {
  private conns = new Set<Conn>()

  add(ws: WSContext, lastSeenAt: number | null = null): Conn {
    const conn: Conn = { ws, alive: true, inflight: new Map(), lastSeenAt }
    this.conns.add(conn)
    return conn
  }

  remove(conn: Conn): void {
    // 连接断开时取消它发起的所有查询，否则抓取会继续跑完并白白消耗配额
    for (const ctrl of conn.inflight.values()) ctrl.abort()
    conn.inflight.clear()
    this.conns.delete(conn)
  }

  send(conn: Conn, msg: ServerMessage): void {
    try {
      conn.ws.send(JSON.stringify(msg))
    } catch {
      /* 连接已断，交给 close 回调清理 */
    }
  }

  broadcast(msg: ServerMessage): void {
    const payload = JSON.stringify(msg)
    for (const c of this.conns) {
      try {
        c.ws.send(payload)
      } catch {
        /* 同上 */
      }
    }
  }

  get size(): number {
    return this.conns.size
  }

  /** 30s 心跳：标记为未存活，下一轮仍未回 pong 就断开 */
  heartbeat(): void {
    for (const c of [...this.conns]) {
      if (!c.alive) {
        try {
          c.ws.close(1001, 'heartbeat timeout')
        } catch {
          /* ignore */
        }
        this.remove(c)
        continue
      }
      c.alive = false
      try {
        c.ws.send(JSON.stringify({ type: 'ping', t: Date.now() }))
      } catch {
        this.remove(c)
      }
    }
  }
}

export const hub = new WsHub()
export type { Conn }
