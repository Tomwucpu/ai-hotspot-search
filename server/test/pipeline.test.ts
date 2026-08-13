import { describe, it, expect } from 'vitest'
import { detectLanguage, normalizeKeyword, normalizeUrl, hashUrl, titleFingerprint, jaccard, trigrams } from '../src/lib/text.js'
import { dedupe, rank, ruleRelevance, isRelevantResult, assessCredibility } from '../src/pipeline/rank.js'
import type { RawResult } from '../src/providers/types.js'

const r = (p: Partial<RawResult> & { title: string; url: string }): RawResult => ({
  sourceId: 'bing',
  ...p,
})

describe('关键词规范化（决策1 的地基）', () => {
  it('全角、大小写、首尾与连续空格都要归一', () => {
    expect(normalizeKeyword('  Ｓｏｒａ  ')).toBe('sora')
    expect(normalizeKeyword('SORA')).toBe('sora')
    expect(normalizeKeyword('大　模型')).toBe('大 模型') // 全角空格 → 半角
    expect(normalizeKeyword('AI   热点')).toBe('ai 热点')
  })
})

describe('内容语种识别（M3 筛选）', () => {
  it('中文、英文与混合内容可区分', () => {
    expect(detectLanguage('大模型推理迎来新突破')).toBe('zh')
    expect(detectLanguage('New reasoning model released today')).toBe('en')
    expect(detectLanguage('OpenAI 发布 GPT-5 API')).toBe('mixed')
  })
})

describe('URL 规范化（跨源去重的地基）', () => {
  it('剥离跟踪参数但保留内容参数', () => {
    expect(normalizeUrl('https://a.com/p?id=3&utm_source=x&spm=y')).toBe('https://a.com/p?id=3')
  })
  it('统一协议、www、尾斜杠、fragment', () => {
    expect(normalizeUrl('http://www.A.com/x/#frag')).toBe('https://a.com/x')
  })
  it('参数顺序不同视为同一 URL', () => {
    expect(hashUrl('https://a.com/p?b=2&a=1')).toBe(hashUrl('https://a.com/p?a=1&b=2'))
  })
  it('非法 URL 不抛异常', () => {
    expect(() => normalizeUrl('不是链接')).not.toThrow()
  })
})

describe('去重与交叉印证', () => {
  it('同一 URL 的不同跟踪参数合并为一条', () => {
    const out = dedupe([
      r({ title: 'OpenAI 发布 Sora', url: 'https://openai.com/sora?utm_source=hn', sourceId: 'hackernews' }),
      r({ title: '完全不同的标题', url: 'https://openai.com/sora', sourceId: 'bing' }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]!.crossRefs).toBe(2)
  })

  it('URL 不同但标题高度相似的，判为同一事件并累计印证数', () => {
    const out = dedupe([
      r({ title: 'OpenAI 正式发布视频生成模型 Sora', url: 'https://a.com/1', sourceId: 'bing' }),
      r({ title: 'OpenAI 正式发布视频生成模型 Sora！', url: 'https://b.com/2', sourceId: 'juejin' }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]!.crossRefs).toBe(2)
    expect(out[0]!.alsoFrom.length).toBe(1)
  })

  it('无关标题不能被误合并', () => {
    const out = dedupe([
      r({ title: 'Rust 异步运行时对比', url: 'https://a.com/1' }),
      r({ title: '大模型推理优化技术', url: 'https://b.com/2' }),
    ])
    expect(out).toHaveLength(2)
  })

  it('组内代表取权威度最高的源', () => {
    const out = dedupe([
      r({ title: '同一件事', url: 'https://x.com/a?utm_source=1', sourceId: 'bing' }),
      r({ title: '同一件事', url: 'https://x.com/a', sourceId: 'arxiv' }),
    ])
    expect(out[0]!.sourceId).toBe('arxiv') // arxiv authority 0.9 > bing 0.4
  })
})

describe('规则相关性（M1 无 AI 时的兜底）', () => {
  it('命中标题的分数高于只命中摘要', () => {
    const inTitle = ruleRelevance(r({ title: 'Sora 深度解析', url: 'https://a.com' }), 'Sora')
    const inSnippet = ruleRelevance(
      r({ title: '无关标题', url: 'https://a.com', snippet: '文中提到 Sora' }),
      'Sora',
    )
    expect(inTitle).toBeGreaterThan(inSnippet)
  })
  it('完全不命中给 0', () => {
    expect(ruleRelevance(r({ title: 'Rust 教程', url: 'https://a.com' }), 'Sora')).toBe(0)
  })

  it('中文长查询按词计算，不再因无空格而把相关结果判成 0', () => {
    const item = r({
      title: '胖东来许昌老店关闭，周边商户回应',
      url: 'https://a.com/event',
    })
    expect(ruleRelevance(item, '胖东来许昌老店关闭周边商户发声')).toBeGreaterThan(0)
  })
})

describe('上游低相关召回过滤', () => {
  const query = '胖东来许昌老店关闭周边商户发声'

  it('保留至少命中两个有效词的结果', () => {
    expect(
      isRelevantResult(
        r({ title: '胖东来许昌老店关闭，周边商户发声', url: 'https://a.com/hit' }),
        query,
      ),
    ).toBe(true)
  })

  it('过滤 Bing 单字歧义与掘金仅命中“关闭”的旧技术文', () => {
    expect(
      isRelevantResult(
        r({ title: '胖的意思、拼音和笔顺', url: 'https://a.com/dictionary' }),
        query,
      ),
    ).toBe(false)
    expect(
      isRelevantResult(
        r({ title: '如何在 Web 关闭页面时发送 Ajax 请求', url: 'https://a.com/close' }),
        query,
      ),
    ).toBe(false)
  })

  it('英文所有格查询与单词查询正常工作', () => {
    expect(
      isRelevantResult(
        r({ title: 'Former Chinese premier Zhu Rongji dies', url: 'https://a.com/zhu' }),
        "Zhu Rongji's death",
      ),
    ).toBe(true)
    expect(isRelevantResult(r({ title: 'DeepSeek releases a new model', url: 'https://a.com/ds' }), 'DeepSeek')).toBe(true)
  })

  it('两词查询必须同时命中，不能把“QQ 更新”退化成任意更新文章', () => {
    expect(
      isRelevantResult(r({ title: 'QQ Windows 版发布更新', url: 'https://a.com/qq-update' }), 'qq更新'),
    ).toBe(true)
    expect(
      isRelevantResult(r({ title: '前端检测新版本，通知用户更新', url: 'https://a.com/update' }), 'qq更新'),
    ).toBe(false)
  })
})

describe('可信度启发式', () => {
  it('多源交叉印证是最强信号，且必须给出依据', () => {
    const [item] = dedupe([
      r({ title: '同一事件', url: 'https://a.com/1', sourceId: 'bing' }),
      r({ title: '同一事件', url: 'https://b.com/2', sourceId: 'juejin' }),
      r({ title: '同一事件', url: 'https://c.com/3', sourceId: 'hackernews' }),
    ])
    const c = assessCredibility(item!)
    expect(c.level).toBe('high')
    expect(c.reasons.join()).toContain('3 个独立来源')
  })

  it('单一来源给出明确依据而不是空标签', () => {
    const [item] = dedupe([r({ title: '孤例', url: 'https://a.com/1' })])
    expect(assessCredibility(item!).reasons.length).toBeGreaterThan(0)
  })

  it('标题党措辞降级', () => {
    const [plain] = dedupe([r({ title: '模型发布说明', url: 'https://a.com/1' })])
    const [clickbait] = dedupe([r({ title: '震惊！这个模型彻底颠覆一切', url: 'https://b.com/2' })])
    expect(assessCredibility(clickbait!).numeric).toBeLessThan(assessCredibility(plain!).numeric)
  })
})

describe('综合分排序', () => {
  it('互动量按源内 z-score 归一，避免 B站播放量直接压过 HN points', () => {
    const items = dedupe([
      // HN：points 量级只有几百
      r({ title: 'HN 头条', url: 'https://h.com/1', sourceId: 'hackernews', metrics: { points: 500 } }),
      r({ title: 'HN 冷门', url: 'https://h.com/2', sourceId: 'hackernews', metrics: { points: 2 } }),
      // 掘金：阅读量动辄几万，不归一会整体碾压 HN
      r({ title: '掘金冷门', url: 'https://j.com/1', sourceId: 'juejin', metrics: { views: 50 } }),
      r({ title: '掘金热帖', url: 'https://j.com/2', sourceId: 'juejin', metrics: { views: 900000 } }),
    ])
    const out = rank(items, '')
    const hnTop = out.findIndex((x) => x.title === 'HN 头条')
    const jjCold = out.findIndex((x) => x.title === '掘金冷门')
    // HN 的源内头部应排在掘金的源内尾部之前
    expect(hnTop).toBeLessThan(jjCold)
  })

  it('同等条件下越新排得越前', () => {
    const now = Date.now()
    const out = rank(
      dedupe([
        r({ title: '旧闻内容', url: 'https://a.com/1', publishedAt: now - 30 * 86400_000 }),
        r({ title: '新鲜内容', url: 'https://b.com/2', publishedAt: now - 3600_000 }),
      ]),
      '',
      now,
    )
    expect(out[0]!.title).toBe('新鲜内容')
  })
})

describe('trigram 相似度', () => {
  it('短串与空串不崩', () => {
    expect(trigrams('')).toEqual(new Set())
    expect(jaccard(trigrams(''), trigrams('abc'))).toBe(0)
  })
  it('指纹剔除标点与空白', () => {
    expect(titleFingerprint('Sora，来了！')).toBe(titleFingerprint('Sora 来了'))
  })
})
