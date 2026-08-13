import { config } from '../config.js'
import { now, sql, tx } from '../db/index.js'
import type { Importance } from '../pipeline/rank.js'

export interface KeywordUpdateItem {
  title: string
  url: string
  sourceId: string
  importance?: Importance | null
}

export interface KeywordUpdateEvent {
  type: 'keyword:update'
  eventId: number
  keywordId: number
  keywordText: string
  newCount: number
  topItems: KeywordUpdateItem[]
  createdAt: number
  replayed?: boolean
}

interface KeywordUpdateRow {
  id: number
  keyword_id: number
  keyword_text: string
  new_count: number
  top_items: string
  created_at: number
}

/**
 * 通知事件必须先持久化再广播。created_at 保持严格单调，客户端只带一个
 * lastSeenAt 也不会因为同毫秒内产生两条事件而漏掉后一条。
 */
export function recordKeywordUpdate(input: {
  keywordId: number
  keywordText: string
  newCount: number
  topItems: KeywordUpdateItem[]
}): KeywordUpdateEvent {
  return tx(() => {
    const latest = sql<{ created_at: number | null }>(
      `SELECT MAX(created_at) AS created_at FROM keyword_updates`,
    ).get()
    const createdAt = Math.max(now(), (latest?.created_at ?? 0) + 1)
    const topItems = input.topItems.slice(0, 3)
    const eventId = sql(
      `INSERT INTO keyword_updates (keyword_id, keyword_text, new_count, top_items, created_at)
       VALUES (?,?,?,?,?)`,
    ).run(
      input.keywordId,
      input.keywordText,
      input.newCount,
      JSON.stringify(topItems),
      createdAt,
    ).lastInsertRowid

    sql(`DELETE FROM keyword_updates WHERE created_at < ?`).run(
      createdAt - config.keywordUpdateRetentionMs,
    )

    return {
      type: 'keyword:update',
      eventId,
      keywordId: input.keywordId,
      keywordText: input.keywordText,
      newCount: input.newCount,
      topItems,
      createdAt,
    }
  })
}

/** 按发生顺序补推；上限避免长时间离线后一次塞爆浏览器消息队列。 */
export function keywordUpdatesSince(
  lastSeenAt: number,
  limit = config.keywordReplayLimit,
): KeywordUpdateEvent[] {
  return sql<KeywordUpdateRow>(
    `SELECT id, keyword_id, keyword_text, new_count, top_items, created_at
       FROM keyword_updates
      WHERE created_at > ?
      ORDER BY created_at ASC, id ASC
      LIMIT ?`,
  )
    .all(Math.max(0, lastSeenAt), Math.max(1, limit))
    .map(toEvent)
}

/**
 * 新连接的安全基线：至少比当前时钟早 1ms，确保随后同毫秒产生的事件仍满足 > lastSeenAt；
 * 若库里的事件时间更靠后（同毫秒高并发时的单调递增），则以库内游标为准。
 */
export function currentKeywordUpdateCursor(): number {
  const row = sql<{ created_at: number | null }>(
    `SELECT MAX(created_at) AS created_at FROM keyword_updates`,
  ).get()
  return Math.max(0, now() - 1, row?.created_at ?? 0)
}

export function deleteKeywordUpdatesBefore(createdAt: number): number {
  return sql(`DELETE FROM keyword_updates WHERE created_at < ?`).run(createdAt).changes
}

function toEvent(row: KeywordUpdateRow): KeywordUpdateEvent {
  let topItems: KeywordUpdateItem[] = []
  try {
    const parsed = JSON.parse(row.top_items) as unknown
    if (Array.isArray(parsed)) topItems = parsed as KeywordUpdateItem[]
  } catch {
    /* 老事件即使 payload 损坏也保留新增数量，不让整次补偿失败。 */
  }
  return {
    type: 'keyword:update',
    eventId: row.id,
    keywordId: row.keyword_id,
    keywordText: row.keyword_text,
    newCount: row.new_count,
    topItems,
    createdAt: row.created_at,
    replayed: true,
  }
}
