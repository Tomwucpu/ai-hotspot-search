import { describe, expect, it } from 'vitest'

import { ensureSchema, now, sql } from '../src/db/index.js'
import { queue } from '../src/jobs/queue.js'
import { keywords } from '../src/services/keywords.js'
import {
  currentKeywordUpdateCursor,
  keywordUpdatesSince,
  recordKeywordUpdate,
} from '../src/services/keywordUpdates.js'

ensureSchema()

let seq = 0

function createKeyword(enabled = false) {
  return keywords.create({
    text: `m4-${process.pid}-${Date.now()}-${seq++}`,
    enabled,
    intervalMinutes: 30,
    providers: null,
    notify: true,
    note: null,
    tags: [],
  })
}

describe('M4 断线通知补偿', () => {
  it('通知先持久化，lastSeenAt 之后的事件按顺序补推', () => {
    const kw = createKeyword()
    const cursor = currentKeywordUpdateCursor()
    const first = recordKeywordUpdate({
      keywordId: kw.id,
      keywordText: kw.text,
      newCount: 2,
      topItems: [{ title: '第一条', url: 'https://example.com/1', sourceId: 'bing' }],
    })
    const second = recordKeywordUpdate({
      keywordId: kw.id,
      keywordText: kw.text,
      newCount: 1,
      topItems: [{ title: '第二条', url: 'https://example.com/2', sourceId: 'arxiv' }],
    })

    const replay = keywordUpdatesSince(cursor)
    expect(replay.map((event) => event.eventId)).toEqual([first.eventId, second.eventId])
    expect(replay.every((event) => event.replayed)).toBe(true)
    expect(keywordUpdatesSince(first.createdAt).map((event) => event.eventId)).toEqual([second.eventId])

    keywords.remove(kw.id, true)
  })
})

describe('M4 关键词任务状态', () => {
  it('列表 DTO 暴露排队、执行和失败状态，完成后不残留进度', () => {
    const kw = createKeyword()
    const jobId = queue.enqueue(
      'keyword:run',
      { keywordId: kw.id, trigger: 'manual' },
      { dedupKey: `keyword:${kw.id}` },
    )!

    expect(keywords.get(kw.id)?.job).toMatchObject({ id: jobId, status: 'pending' })

    const claimed = queue.claim(`m4-test-${seq}`)!
    expect(claimed.id).toBe(jobId)
    expect(keywords.get(kw.id)?.job).toMatchObject({ id: jobId, status: 'running', attempts: 1 })

    queue.fail({ ...claimed, attempts: claimed.max_attempts }, new Error('测试失败'))
    expect(keywords.get(kw.id)?.job).toMatchObject({ id: jobId, status: 'failed', lastError: '测试失败' })

    sql(
      `UPDATE jobs SET status='pending', dedup_key=?, run_at=?, last_error=NULL, updated_at=? WHERE id=?`,
    ).run(`keyword:${kw.id}`, now(), now(), jobId)
    expect(keywords.get(kw.id)?.job).toMatchObject({ id: jobId, status: 'pending' })
    queue.complete(jobId)
    expect(keywords.get(kw.id)?.job).toBeNull()

    keywords.remove(kw.id, true)
  })

  it('关键词改配置后，worker 可从数据库读取最新快照而非陈旧 payload', () => {
    const kw = createKeyword()
    const jobId = queue.enqueue(
      'keyword:run',
      { keywordId: kw.id, trigger: 'scheduled' },
      { dedupKey: `keyword:${kw.id}`, runAt: now() + 60_000 },
    )!
    keywords.update(kw.id, { text: `${kw.text}-renamed`, providers: ['arxiv'] })

    const stored = sql<{ payload: string }>(`SELECT payload FROM jobs WHERE id = ?`).get(jobId)
    expect(JSON.parse(stored!.payload)).toEqual({ keywordId: kw.id, trigger: 'scheduled' })
    expect(keywords.get(kw.id)).toMatchObject({ text: `${kw.text}-renamed`, providers: ['arxiv'] })

    queue.complete(jobId)
    keywords.remove(kw.id, true)
  })

  it('停用会撤销尚未领取的自动任务，但不影响手动执行语义', () => {
    const kw = createKeyword(true)
    const scheduled = queue.enqueue(
      'keyword:run',
      { keywordId: kw.id, trigger: 'scheduled' },
      { dedupKey: `keyword:${kw.id}`, runAt: now() + 60_000 },
    )!

    keywords.update(kw.id, { enabled: false })
    expect(sql<{ status: string }>(`SELECT status FROM jobs WHERE id = ?`).get(scheduled)?.status).toBe('done')
    expect(keywords.get(kw.id)?.job).toBeNull()

    const manual = queue.enqueue(
      'keyword:run',
      { keywordId: kw.id, trigger: 'manual' },
      { dedupKey: `keyword:${kw.id}` },
    )!
    expect(manual).toBeGreaterThan(0)
    queue.complete(manual)
    keywords.remove(kw.id, true)
  })
})
