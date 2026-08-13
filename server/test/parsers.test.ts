import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseHackerNews } from '../src/providers/hackernews.js'
import { parseJuejin } from '../src/providers/juejin.js'
import { parseBingRss, parseRssDate, marketFor } from '../src/providers/bing.js'
import { parseArxiv } from '../src/providers/arxiv.js'
import { parseBilibili, signWbi } from '../src/providers/bilibili.js'
import { parse36Kr } from '../src/providers/kr36.js'
import { parseWeiboHot } from '../src/providers/weibo.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (f: string) => readFileSync(resolve(here, 'fixtures', f), 'utf8')

/**
 * 快照测试的目的不是断言具体内容，而是守住「解析器静默失效」这个失败模式：
 * 上游改结构时解析器不会抛错，只会安静返回空数组。所以每个用例都必须断言
 * 「解析出的条数 > 0」以及关键字段非空。
 */
describe('provider 解析器（真实响应 fixture）', () => {
  it('HackerNews — Algolia JSON', () => {
    const rs = parseHackerNews(fixture('hackernews.json'))
    expect(rs.length).toBeGreaterThan(0)
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.url).toMatch(/^https?:\/\//)
      expect(r.sourceId).toBe('hackernews')
      expect(typeof r.metrics?.points).toBe('number')
    }
    // 时间戳必须落在合理区间，秒/毫秒搞反会掉到 1970
    const withTime = rs.filter((r) => r.publishedAt)
    expect(withTime.length).toBeGreaterThan(0)
    for (const r of withTime) expect(r.publishedAt!).toBeGreaterThan(Date.parse('2005-01-01'))
  })

  it('掘金 — 搜索 JSON', () => {
    const rs = parseJuejin(fixture('juejin.json'))
    expect(rs.length).toBeGreaterThan(0)
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.url).toMatch(/^https:\/\/juejin\.cn\/post\/\d+$/)
      expect(r.sourceId).toBe('juejin')
    }
    // ctime 是字符串秒级时间戳，乘 1000 才对
    const t = rs.find((r) => r.publishedAt)!.publishedAt!
    expect(t).toBeGreaterThan(Date.parse('2015-01-01'))
    expect(t).toBeLessThan(Date.now() + 86_400_000)
  })

  it('掘金 — err_no 非 0 必须抛错而不是静默返回空', () => {
    expect(() => parseJuejin('{"err_no":403,"err_msg":"forbidden","data":[]}')).toThrow()
  })

  it('Bing — RSS', () => {
    const rs = parseBingRss(fixture('bing.rss.xml'))
    expect(rs.length).toBeGreaterThan(0)
    expect(rs.length).toBeLessThanOrEqual(10) // 实测固定 10 条上限
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.url).toMatch(/^https?:\/\//)
      expect(r.sourceId).toBe('bing')
      expect(r.publishedAt).toBeUndefined()
      expect(r.discoveredAt).toBeGreaterThan(Date.parse('2020-01-01'))
    }
  })

  it('Bing — 中文本地化 pubDate 能解析，且失败时返回 undefined 而非 NaN', () => {
    expect(parseRssDate('週二, 11 8月 2026 05:33:00 GMT')).toBe(Date.UTC(2026, 7, 11, 5, 33, 0))
    expect(parseRssDate('Tue, 11 Aug 2026 05:33:00 GMT')).toBe(Date.UTC(2026, 7, 11, 5, 33, 0))
    expect(parseRssDate('完全不是日期')).toBeUndefined()
    expect(parseRssDate(undefined)).toBeUndefined()
  })

  it('arXiv — Atom', () => {
    const rs = parseArxiv(fixture('arxiv.atom.xml'))
    expect(rs.length).toBeGreaterThan(0)
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.title).not.toMatch(/\n/) // 标题必须折叠换行，否则去重指纹算不准
      expect(r.url).toMatch(/arxiv\.org/)
      expect(r.sourceId).toBe('arxiv')
    }
  })

  it('B站 — WBI 搜索 JSON', () => {
    const rs = parseBilibili(fixture('bilibili.json'))
    expect(rs.length).toBeGreaterThan(0)
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.title).not.toMatch(/<em/)
      expect(r.url).toMatch(/^https:\/\/www\.bilibili\.com\/video\//)
      expect(r.sourceId).toBe('bilibili')
      expect(r.publishedAt).toBeGreaterThan(Date.parse('2020-01-01'))
    }
    expect(rs[0]!.metrics?.views).toBe(123_000)
    expect(rs[1]!.metrics?.likes).toBe(12_000)
  })

  it('B站 — voucher 风控必须当作失败，不能记成 0 条成功', () => {
    expect(() => parseBilibili('{"code":0,"data":{"v_voucher":"voucher_x"}}')).toThrow(/风控/)
  })

  it('B站 — WBI 签名稳定且过滤保留字符', () => {
    const signed = signWbi(
      { keyword: "DeepSeek!'()*", page: 1, wts: 1700000000 },
      '7cd084941338484aae1ad9425b84077c',
      '4932caff0ff746eab6f01bf08b70ac45',
    )
    expect(signed.get('keyword')).toBe('DeepSeek')
    expect(signed.get('w_rid')).toMatch(/^[a-f0-9]{32}$/)
    expect(signWbi(
      { page: 1, keyword: "DeepSeek!'()*", wts: 1700000000 },
      '7cd084941338484aae1ad9425b84077c',
      '4932caff0ff746eab6f01bf08b70ac45',
    ).get('w_rid')).toBe(signed.get('w_rid'))
  })

  it('36氪 — gateway 搜索 JSON', () => {
    const rs = parse36Kr(fixture('36kr.json'))
    expect(rs.length).toBeGreaterThan(0)
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.url).toMatch(/^https:\/\/36kr\.com\/p\/\d+$/)
      expect(r.sourceId).toBe('36kr')
    }
    expect(rs[0]).toMatchObject({ author: '36氪未来消费' })
    expect(rs[0]!.metrics?.views).toBe(189_856)
  })

  it('微博 — 热搜 JSON', () => {
    const rs = parseWeiboHot(fixture('weibo-hot.json'))
    expect(rs.length).toBeGreaterThan(0)
    for (const r of rs) {
      expect(r.title).toBeTruthy()
      expect(r.url).toMatch(/^https:\/\/s\.weibo\.com\/weibo\?q=/)
      expect(r.sourceId).toBe('weibo')
      expect(r.metrics?.views).toBeGreaterThan(0)
    }
    expect(rs[0]!.snippet).toContain('热搜第 20 位')
  })

  it('所有解析器面对空/垃圾输入不能崩', () => {
    expect(parseHackerNews('{}')).toEqual([])
    expect(parseBingRss('<rss><channel></channel></rss>')).toEqual([])
    expect(parseArxiv('<feed></feed>')).toEqual([])
    expect(parseJuejin('{"err_no":0,"data":[]}')).toEqual([])
    expect(parseBilibili('{"code":0,"data":{"result":[]}}')).toEqual([])
    expect(parse36Kr('{"code":0,"data":{"itemList":[]}}')).toEqual([])
    expect(parseWeiboHot('{"ok":1,"data":{"realtime":[]}}')).toEqual([])
  })

  it('单条结果的 RSS 不会被当成对象漏掉（XML 解析器的经典坑）', () => {
    const one = `<rss><channel><item><title>只有一条</title><link>https://a.com/x</link></item></channel></rss>`
    const rs = parseBingRss(one)
    expect(rs).toHaveLength(1)
    expect(rs[0]!.title).toBe('只有一条')
  })
})

describe('Bing 市场选择', () => {
  it('中文查询走 zh-CN，否则默认落到 zh-TW 市场退化成单字匹配', () => {
    expect(marketFor('大模型')).toEqual({ mkt: 'zh-CN', setlang: 'zh-Hans' })
    expect(marketFor('人工智能 Sora')).toEqual({ mkt: 'zh-CN', setlang: 'zh-Hans' })
  })
  it('纯英文查询走 en-US', () => {
    expect(marketFor('quantum computing')).toEqual({ mkt: 'en-US', setlang: 'en' })
    expect(marketFor('Sora')).toEqual({ mkt: 'en-US', setlang: 'en' })
  })
})
