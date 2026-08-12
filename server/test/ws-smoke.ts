/**
 * WS 冒烟测试：验证分阶段推送顺序与取消。
 * 用法：npx tsx test/ws-smoke.ts [关键词]
 */
const q = process.argv[2] ?? 'Sora'
const ws = new WebSocket('ws://localhost:8787/ws')
const t0 = Date.now()
const el = () => `+${((Date.now() - t0) / 1000).toFixed(2)}s`

ws.onopen = () => {
  console.log(`${el()} 已连接，发起查询「${q}」`)
  ws.send(JSON.stringify({ type: 'search', requestId: 'r1', q }))
}

ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data)) as Record<string, unknown>
  switch (m.type) {
    case 'search:partial':
      console.log(`${el()} partial  ${m.sourceId} → ${m.count} 条`)
      break
    case 'provider:status':
      console.log(`${el()} status   ${m.sourceId} = ${m.status} (${m.detail ?? ''})`)
      break
    case 'search:ranked': {
      const rs = m.results as { sourceId: string; title: string; crossRefs: number; alsoFrom: string[] }[]
      console.log(`${el()} ranked   去重后 ${rs.length} 条`)
      for (const r of rs.slice(0, 5)) {
        const also = r.alsoFrom.length ? ` ←也见于 ${r.alsoFrom.join(',')}` : ''
        console.log(`          [${r.sourceId}] x${r.crossRefs}${also} ${r.title.slice(0, 40)}`)
      }
      break
    }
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
}, 45_000)
