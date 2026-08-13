import { z } from 'zod'
import { config } from '../config.js'
import { sql, tx, now } from '../db/index.js'
import { normalizeKeyword } from '../lib/text.js'
import { providerMap } from '../providers/index.js'
import { queue, type KeywordJobStatus } from '../jobs/queue.js'

export const createKeywordSchema = z.object({
  text: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  intervalMinutes: z.number().int().min(config.minIntervalMinutes).max(60 * 24 * 7).default(60),
  providers: z.array(z.string()).nullable().default(null),
  notify: z.boolean().default(true),
  note: z.string().max(500).nullable().default(null),
  tags: z.array(z.string()).default([]),
})

export const updateKeywordSchema = createKeywordSchema.partial()

export type CreateKeywordInput = z.infer<typeof createKeywordSchema>
export type UpdateKeywordInput = z.infer<typeof updateKeywordSchema>

export interface KeywordRow {
  id: number
  text: string
  text_norm: string
  enabled: number
  interval_minutes: number
  providers: string | null
  notify: number
  note: string | null
  tags: string
  last_run_at: number | null
  next_run_at: number | null
  created_at: number
  updated_at: number
  deleted_at: number | null
}

export interface KeywordDto {
  id: number
  text: string
  enabled: boolean
  intervalMinutes: number
  providers: string[] | null
  notify: boolean
  note: string | null
  tags: string[]
  lastRunAt: number | null
  nextRunAt: number | null
  createdAt: number
  updatedAt: number
  /** 最近一次抓取的新增条数，列表页要展示的徽标 */
  newCount: number
  totalSeen: number
  job: KeywordJobStatus | null
}

function toDto(r: KeywordRow, job: KeywordJobStatus | null = null): KeywordDto {
  const stats = sql<{ new_count: number }>(
    `SELECT COALESCE(SUM(is_new), 0) AS new_count FROM results
      WHERE run_id = (SELECT id FROM search_runs WHERE keyword_id = ?
                       ORDER BY started_at DESC LIMIT 1)`,
  ).get(r.id)
  const seen = sql<{ n: number }>(
    `SELECT count(*) AS n FROM keyword_seen WHERE keyword_id = ?`,
  ).get(r.id)

  return {
    id: r.id,
    text: r.text,
    enabled: !!r.enabled,
    intervalMinutes: r.interval_minutes,
    providers: r.providers ? (JSON.parse(r.providers) as string[]) : null,
    notify: !!r.notify,
    note: r.note,
    tags: JSON.parse(r.tags) as string[],
    lastRunAt: r.last_run_at,
    nextRunAt: r.next_run_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    newCount: stats?.new_count ?? 0,
    totalSeen: seen?.n ?? 0,
    job,
  }
}

export class KeywordConflict extends Error {
  constructor(readonly existing: KeywordDto) {
    super('关键词已存在')
  }
}

function validateProviders(ids: string[] | null | undefined): string[] | null {
  if (!ids || !ids.length) return null
  const bad = ids.filter((i) => {
    const provider = providerMap.get(i)
    return !provider || !(provider.capabilities ?? ['search']).includes('search')
  })
  if (bad.length) throw new Error(`未知数据源：${bad.join(', ')}`)
  return ids
}

export const keywords = {
  list(opts: { enabled?: boolean; tag?: string; includeDeleted?: boolean } = {}): KeywordDto[] {
    const where: string[] = []
    const params: unknown[] = []
    if (!opts.includeDeleted) where.push('deleted_at IS NULL')
    if (opts.enabled !== undefined) {
      where.push('enabled = ?')
      params.push(opts.enabled ? 1 : 0)
    }
    const rows = sql<KeywordRow>(
      `SELECT * FROM keywords ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY enabled DESC, updated_at DESC`,
    ).all(...params)

    const jobs = queue.keywordStatuses(rows.map((row) => row.id))
    const dtos = rows.map((row) => toDto(row, jobs.get(row.id) ?? null))
    return opts.tag ? dtos.filter((d) => d.tags.includes(opts.tag!)) : dtos
  },

  get(id: number): KeywordDto | null {
    const r = sql<KeywordRow>(`SELECT * FROM keywords WHERE id = ? AND deleted_at IS NULL`).get(id)
    return r ? toDto(r, queue.keywordStatuses([id]).get(id) ?? null) : null
  },

  /**
   * 决策1：text_norm 唯一，重复添加**返回既有项而不是报错**。
   * 报错是把问题丢回给用户；返回既有项前端可以直接高亮定位过去。
   */
  create(input: CreateKeywordInput): KeywordDto {
    const textNorm = normalizeKeyword(input.text)
    if (!textNorm) throw new Error('关键词不能为空')
    const providers = validateProviders(input.providers)
    const tags = cleanTags(input.tags)

    return tx(() => {
      const existing = sql<KeywordRow>(
        `SELECT * FROM keywords WHERE text_norm = ? AND deleted_at IS NULL`,
      ).get(textNorm)
      if (existing) throw new KeywordConflict(toDto(existing))

      // 启用时立即安排一次，让用户马上看到反馈，而不是干等一个周期
      const nextRunAt = input.enabled ? now() : null
      const id = sql(
        `INSERT INTO keywords (text, text_norm, enabled, interval_minutes, providers, notify,
           note, tags, next_run_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        input.text.trim(),
        textNorm,
        input.enabled,
        input.intervalMinutes,
        providers ? JSON.stringify(providers) : null,
        input.notify,
        input.note,
        JSON.stringify(tags),
        nextRunAt,
        now(),
        now(),
      ).lastInsertRowid

      return toDto(sql<KeywordRow>(`SELECT * FROM keywords WHERE id = ?`).get(id)!)
    })
  },

  /**
   * 决策5：改 interval 或从停用切回启用，必须重算 next_run_at。
   * 漏掉这步会出现「把间隔从 6 小时改成 30 分钟，却还要等 6 小时才生效」的 bug。
   */
  update(id: number, patch: UpdateKeywordInput): KeywordDto {
    return tx(() => {
      const cur = sql<KeywordRow>(`SELECT * FROM keywords WHERE id = ? AND deleted_at IS NULL`).get(id)
      if (!cur) throw new Error('关键词不存在')

      if (patch.text !== undefined) {
        const norm = normalizeKeyword(patch.text)
        if (!norm) throw new Error('关键词不能为空')
        const clash = sql<KeywordRow>(
          `SELECT * FROM keywords WHERE text_norm = ? AND id <> ? AND deleted_at IS NULL`,
        ).get(norm, id)
        if (clash) throw new KeywordConflict(toDto(clash))
      }

      const providers =
        patch.providers !== undefined ? validateProviders(patch.providers) : undefined

      const nextEnabled = patch.enabled ?? !!cur.enabled
      const nextInterval = patch.intervalMinutes ?? cur.interval_minutes
      const nextTags = patch.tags === undefined ? undefined : cleanTags(patch.tags)

      let nextRunAt = cur.next_run_at
      if (!nextEnabled) {
        nextRunAt = null // 停用即退出调度
      } else if (!cur.enabled && nextEnabled) {
        nextRunAt = now() // 重新启用 → 立即跑一次
      } else if (patch.intervalMinutes !== undefined && patch.intervalMinutes !== cur.interval_minutes) {
        // 间隔变了，以上次执行时间为基准重算；从未跑过就立即跑
        nextRunAt = cur.last_run_at ? cur.last_run_at + nextInterval * 60_000 : now()
      }

      sql(
        `UPDATE keywords SET
           text = COALESCE(?, text),
           text_norm = COALESCE(?, text_norm),
           enabled = ?, interval_minutes = ?,
           providers = CASE WHEN ? = 1 THEN ? ELSE providers END,
           notify = COALESCE(?, notify),
           note = CASE WHEN ? = 1 THEN ? ELSE note END,
           tags = COALESCE(?, tags),
           next_run_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        patch.text?.trim() ?? null,
        patch.text !== undefined ? normalizeKeyword(patch.text) : null,
        nextEnabled,
        nextInterval,
        patch.providers !== undefined ? 1 : 0,
        providers ? JSON.stringify(providers) : null,
        patch.notify ?? null,
        patch.note !== undefined ? 1 : 0,
        patch.note ?? null,
        nextTags !== undefined ? JSON.stringify(nextTags) : null,
        nextRunAt,
        now(),
        id,
      )
      if (!nextEnabled) queue.cancelPendingKeyword(id)
      return toDto(sql<KeywordRow>(`SELECT * FROM keywords WHERE id = ?`).get(id)!)
    })
  },

  /**
   * 决策2：默认软删。历史结果和 AI 摘要是花了钱换来的，硬删会一起丢。
   * purge=true 才连历史一并清除。
   */
  remove(id: number, purge = false): { purged: boolean } {
    return tx(() => {
      const cur = sql<KeywordRow>(`SELECT * FROM keywords WHERE id = ?`).get(id)
      if (!cur) throw new Error('关键词不存在')

      if (purge) {
        queue.cancelPendingKeyword(id)
        // search_runs.keyword_id 是 ON DELETE SET NULL，历史 run 会保留但脱钩；
        // 真正要「连同历史一并清除」就得显式删 run（results 随之级联）。
        sql(`DELETE FROM results WHERE run_id IN (SELECT id FROM search_runs WHERE keyword_id = ?)`).run(id)
        sql(`DELETE FROM search_runs WHERE keyword_id = ?`).run(id)
        sql(`DELETE FROM keyword_seen WHERE keyword_id = ?`).run(id)
        sql(`DELETE FROM keywords WHERE id = ?`).run(id)
        return { purged: true }
      }

      queue.cancelPendingKeyword(id)
      sql(`UPDATE keywords SET deleted_at = ?, enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?`).run(
        now(),
        now(),
        id,
      )
      return { purged: false }
    })
  },

  /** 批量启停/删除 —— 关键词攒到几十个后是刚需 */
  batch(ids: number[], action: 'enable' | 'disable' | 'delete'): number {
    return tx(() => {
      let n = 0
      for (const id of ids) {
        try {
          if (action === 'delete') keywords.remove(id, false)
          else keywords.update(id, { enabled: action === 'enable' })
          n++
        } catch {
          /* 单条失败不影响其余 */
        }
      }
      return n
    })
  },
}

function cleanTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].slice(0, 30)
}
