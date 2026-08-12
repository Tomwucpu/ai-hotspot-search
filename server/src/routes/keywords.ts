import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  keywords,
  createKeywordSchema,
  updateKeywordSchema,
  KeywordConflict,
} from '../services/keywords.js'
import { queue } from '../jobs/queue.js'
import type { KeywordRunPayload } from '../jobs/worker.js'

const idParam = z.object({ id: z.coerce.number().int().positive() })

export const keywordRoutes = new Hono()
  .get(
    '/',
    zValidator(
      'query',
      z.object({
        enabled: z.enum(['true', 'false']).optional(),
        tag: z.string().optional(),
      }),
    ),
    (c) => {
      const { enabled, tag } = c.req.valid('query')
      return c.json({
        items: keywords.list({
          enabled: enabled === undefined ? undefined : enabled === 'true',
          tag,
        }),
      })
    },
  )

  .post('/', zValidator('json', createKeywordSchema), (c) => {
    try {
      return c.json({ item: keywords.create(c.req.valid('json')) }, 201)
    } catch (e) {
      // 决策1：重复不是错误，返回既有项 + 200，让前端高亮定位过去
      if (e instanceof KeywordConflict) {
        return c.json({ item: e.existing, duplicate: true }, 200)
      }
      return c.json({ error: msg(e) }, 400)
    }
  })

  .patch('/batch', zValidator('json', z.object({
    ids: z.array(z.number().int().positive()).min(1),
    action: z.enum(['enable', 'disable', 'delete']),
  })), (c) => {
    const { ids, action } = c.req.valid('json')
    return c.json({ affected: keywords.batch(ids, action) })
  })

  .get('/:id', zValidator('param', idParam), (c) => {
    const item = keywords.get(c.req.valid('param').id)
    return item ? c.json({ item }) : c.json({ error: '关键词不存在' }, 404)
  })

  .patch('/:id', zValidator('param', idParam), zValidator('json', updateKeywordSchema), (c) => {
    try {
      return c.json({ item: keywords.update(c.req.valid('param').id, c.req.valid('json')) })
    } catch (e) {
      if (e instanceof KeywordConflict) return c.json({ error: '与既有关键词重复', existing: e.existing }, 409)
      return c.json({ error: msg(e) }, 400)
    }
  })

  .delete(
    '/:id',
    zValidator('param', idParam),
    zValidator('query', z.object({ purge: z.enum(['true', 'false']).optional() })),
    (c) => {
      try {
        const r = keywords.remove(c.req.valid('param').id, c.req.valid('query').purge === 'true')
        return c.json(r)
      } catch (e) {
        return c.json({ error: msg(e) }, 400)
      }
    },
  )

  // 决策4：停用只停自动调度，手动触发仍然允许
  .post('/:id/run', zValidator('param', idParam), (c) => {
    const id = c.req.valid('param').id
    const kw = keywords.get(id)
    if (!kw) return c.json({ error: '关键词不存在' }, 404)

    const jobId = queue.enqueue(
      'keyword:run',
      { keywordId: id, text: kw.text, providers: kw.providers, trigger: 'manual' } satisfies KeywordRunPayload,
      { dedupKey: `keyword:${id}` },
    )
    // enqueue 返回 null = 已有同关键词任务在排队，属于正常幂等行为
    return c.json({ queued: jobId !== null, jobId })
  })

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
