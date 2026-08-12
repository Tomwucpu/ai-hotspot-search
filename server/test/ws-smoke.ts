/**
 * WS 冒烟测试：验证分阶段推送顺序（扩展 → 每源到达 → 初排 → AI 重排 → 摘要流 → 结束）。
 * 用法：npx tsx test/ws-smoke.ts [关键词] [端口]
 *
 * AI 关闭（AI_ENABLED=false）时应看到 ai:status 降级消息，然后照常收到 done ——
 * 这条路径必须能跑通，它就是「没有 AI 也是个可用产品」的验收标准。
 */
const q = process.argv[2] ?? 'Sora'
const port = process.argv[3] ?? '8787'
const ws = new WebSocket(`ws://localhost:${port}/ws`)
const t0 = Date.now()
const el = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`
let summaryChars = 0

ws.onopen = () => {
  console.log(`${el()} 已连接，发起查询「${q}」`)
  ws.send(JSON.stringify({ type: 'search', requestId: 'r1', q }))
}

ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data)) as Record<string, any>
  switch (m.type) {
    case 'search:expanded':
      console.log(
        `${el()} expanded zh=[${m.zh.join('/')}] en=[${m.en.join('/')}] intent=${m.intent} (${m.origin})`,
      )
      break
    case 'search:partial':
      console.log(`${el()} partial  ${m.sourceId} → ${m.count} 条`)
      break
    case 'provider:status':
      console.log(`${el()} status   ${m.sourceId} = ${m.status} (${m.detail ?? ''})`)
      break
    case 'search:ranked': {
      const rs = m.results as { sourceId: string; title: string; crossRefs: number; alsoFrom: string[] }[]
      console.log(`${el()} ranked   去重后 ${rs.length} 条（规则分）`)
      for (const r of rs.slice(0, 5)) {
        const also = r.alsoFrom.length ? ` ←也见于 ${r.alsoFrom.join(',')}` : ''
        console.log(`          [${r.sourceId}] x${r.crossRefs}${also} ${r.title.slice(0, 40)}`)
      }
      break
    }
    case 'search:scored': {
      const rs = m.results as { sourceId: string; title: string; relevance: number; importance: string; aiStatus: string }[]
      const done = rs.filter((r) => r.aiStatus === 'done').length
      console.log(`${el()} scored   ${done}/${rs.length} 条有 AI 评分`)
      for (const r of rs.slice(0, 5)) {
        console.log(
          `          [${r.importance ?? '-'}] 相关性 ${r.relevance ?? '-'} ${r.title.slice(0, 40)}`,
        )
      }
      break
    }
    case 'search:summary':
      summaryChars += String(m.delta).length
      process.stdout.write(m.delta)
      break
    case 'search:summary:done':
      console.log(
        `\n${el()} summary  ${summaryChars} 字流式到达，主题 ${m.summary.themes.length} 个${m.reused ? '（复用）' : ''}`,
      )
      break
    case 'ai:status':
      console.log(`${el()} ai       ${m.available ? '可用' : '降级'}：${m.text ?? m.reason}`)
      break
    case 'search:done':
      console.log(`${el()} done     runId=${m.runId}`)
      ws.close()
      process.exit(0)
      break
    case 'search:error':
      console.log(`${el()} error    ${m.message}`)
      process.exit(1)
      break
    case 'ping':
      ws.send(JSON.stringify({ type: 'ping' }))
      break
  }
}

ws.onerror = (e) => {
  console.error('WS 错误', e)
  process.exit(1)
}

setTimeout(() => {
  console.error('超时未收到 done')
  process.exit(1)
}, 90_000)
