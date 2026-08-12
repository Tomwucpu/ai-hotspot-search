/**
 * AI 请求体检查器。
 *
 * 默认**不发网络请求**：把三次调用的请求体原样打印出来，用于核对提示词、
 * 结构化输出 schema 与 max_tokens 是否符合预期。
 * 提示词是这套东西里最容易改坏又最难发现改坏了的部分，值得有个能直接看的入口。
 *
 * 用法：
 *   npx tsx test/ai-dryrun.ts            # 只打印请求体，不花钱
 *   AI_BASE_URL=... AI_API_KEY=... AI_MODEL=... npx tsx test/ai-dryrun.ts --live
 *                                        # 真的调用一次三段链路（会产生费用）
 */
import { config } from '../src/config.js'
import { ensureSchema, sql, now } from '../src/db/index.js'
import { buildEvalParams, loadCandidates, parseEvaluation } from '../src/ai/evaluate.js'
import { buildSummaryParams, loadSummaryCandidates, extractOverview } from '../src/ai/summarize.js'
import { EXPAND_SYSTEM } from '../src/ai/prompts.js'
import { EXPANSION_SCHEMA } from '../src/ai/schemas.js'
import { buildOpenAIBody, checkAvailable, todaySpendUsd } from '../src/ai/client.js'

ensureSchema()
const live = process.argv.includes('--live')

// 造一个有代表性的 run：多源、有交叉印证、有标题党、有一手论文
const runId = sql(
  `INSERT INTO search_runs (keyword_text, keyword_norm, trigger, started_at, status)
   VALUES ('Sora','sora','live',?, 'done')`,
).run(now()).lastInsertRowid

const fixtures = [
  ['arxiv', 'Video Generation Models as World Simulators', 'https://arxiv.org/abs/2402.00001', 3, { points: 0 }],
  ['hackernews', 'OpenAI releases Sora 2 with 60s video', 'https://news.ycombinator.com/item?id=1', 3, { points: 820, comments: 340 }],
  ['juejin', '震惊！Sora 彻底颠覆整个视频行业', 'https://juejin.cn/post/1', 1, { views: 51000 }],
  ['bing', 'Sora 使用教程：从入门到上手', 'https://example.com/tutorial', 1, {}],
] as const

fixtures.forEach(([sourceId, title, url, crossRefs, metrics], i) => {
  sql(
    `INSERT INTO results (run_id, source_id, title, url, url_hash, snippet, published_at, metrics,
       cross_refs, ai_status, relevance, credibility, credibility_reasons, base_score, score, created_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'pending', 60, 'medium', '[]', ?, ?, ?)`,
  ).run(
    runId,
    sourceId,
    title,
    url,
    `dry-${runId}-${i}`,
    '这里是摘要文本，用于检查截断长度与排版。',
    now() - i * 3600_000,
    JSON.stringify(metrics),
    crossRefs,
    1 - i * 0.1,
    1 - i * 0.1,
    now(),
  )
})

const line = (s: string) => console.log(`\n${'─'.repeat(70)}\n${s}\n${'─'.repeat(70)}`)

line('① Query Expansion')
console.log(
  JSON.stringify(
    buildOpenAIBody({
      model: config.ai.expandModel,
      max_tokens: 512,
      system: EXPAND_SYSTEM.slice(0, 120) + ' …（省略）',
      messages: [{ role: 'user', content: '关键词：sora' }],
      schema: EXPANSION_SCHEMA,
    }),
    null,
    2,
  ),
)

const candidates = loadCandidates(runId)
const evalParams = buildEvalParams('Sora', 'product', candidates)
const evalBody = buildOpenAIBody(evalParams)
line(`② 批量评估（${candidates.length} 条 → 1 次调用，max_tokens=${evalParams.max_tokens}）`)
console.log('response_format：', JSON.stringify(evalBody.response_format))
console.log('\nuser 内容：\n')
console.log(evalParams.messages[0]!.content)

const summaryParams = buildSummaryParams('Sora', loadSummaryCandidates(runId))
line(`③ 摘要（top ${loadSummaryCandidates(runId).length}，max_tokens=${summaryParams.max_tokens}）`)
console.log('response_format：', JSON.stringify(buildOpenAIBody(summaryParams).response_format))
console.log('\nuser 内容：\n')
console.log(summaryParams.messages[0]!.content)

line('检查项')
console.log('三件套：', JSON.stringify({ baseUrl: config.ai.baseUrl || '（未配置）', model: config.ai.model || '（未配置）' }))
console.log('可用性：', checkAvailable() ?? 'ok')
console.log('今日花销：$' + todaySpendUsd().toFixed(4), '／上限 $' + config.ai.dailyBudgetUsd)

if (!live) {
  console.log('\n（未加 --live，以上均未发出网络请求）')
  process.exit(0)
}

// ── 真实调用 ─────────────────────────────────────────────────────────
const { expandQuery } = await import('../src/ai/expand.js')
const { evaluateNow } = await import('../src/ai/evaluate.js')
const { summarizeStream } = await import('../src/ai/summarize.js')

line('--live：实际调用')
const t0 = Date.now()
const expansion = await expandQuery('sora')
console.log(`扩展 (${Date.now() - t0}ms)`, expansion)

const t1 = Date.now()
const verdicts = await evaluateNow('Sora', expansion.intent, candidates)
console.log(`\n评估 (${Date.now() - t1}ms)`)
for (const v of verdicts) {
  console.log(
    `  [${v.idx}] 相关性 ${v.relevance} · ${v.importance} · 可信度 ${v.credibility}` +
      `\n      依据：${v.credibilityReasons.join(' / ')}\n      标签：${v.tags.join(' ')}`,
  )
}

const t2 = Date.now()
process.stdout.write('\n摘要（流式）：')
const summary = await summarizeStream('Sora', loadSummaryCandidates(runId), {
  onDelta: (d) => process.stdout.write(d),
})
console.log(`\n\n（${Date.now() - t2}ms）主题 ${summary.payload.themes.length} 个，` +
  `时间线 ${summary.payload.timeline.length} 条，相关查询 ${summary.payload.relatedQueries.join('、')}`)

console.log('\n今日累计花销：$' + todaySpendUsd().toFixed(4))

// 让未使用的导入参与检查，避免它们在改动中悄悄失效
void parseEvaluation
void extractOverview