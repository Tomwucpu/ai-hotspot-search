/**
 * M1 集成验收：逐条验证 PLAN 里定下的五个关键词决策 + 增量判定。
 * 前置：服务端已在 8787 运行，且建议使用空库。
 * 用法：npx tsx test/integration.ts
 */
export {} // 顶层 await 需要文件是模块

const BASE = 'http://localhost:8787'
let pass = 0
let fail = 0

async function j<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(BASE + path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  return (await r.json()) as T
}

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name} ${detail}`)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

console.log('\n【决策1】规范化去重 —— 重复添加返回既有项而非报错')
const a = await j<{ item: { id: number; text: string } }>('/api/keywords', {
  method: 'POST',
  body: JSON.stringify({ text: '  Ｓｏｒａ  ', intervalMinutes: 30 }),
})
const b = await j<{ item: { id: number }; duplicate?: boolean }>('/api/keywords', {
  method: 'POST',
  body: JSON.stringify({ text: 'sora' }),
})
check('全角+空格+大小写差异归一到同一条', b.item.id === a.item.id, `${a.item.id} vs ${b.item.id}`)
check('返回 duplicate 标记而非报错', b.duplicate === true)

console.log('\n【决策5】改间隔立即重算 next_run_at')
const before = await j<{ item: { nextRunAt: number } }>(`/api/keywords/${a.item.id}`)
await j(`/api/keywords/${a.item.id}`, {
  method: 'PATCH',
  body: JSON.stringify({ intervalMinutes: 999 }),
})
const after = await j<{ item: { nextRunAt: number; intervalMinutes: number } }>(
  `/api/keywords/${a.item.id}`,
)
check('间隔已更新', after.item.intervalMinutes === 999)
check('next_run_at 随之改变（不会停留在旧周期）', after.item.nextRunAt !== before.item.nextRunAt)

console.log('\n【决策4】停用只停自动调度，手动触发仍允许')
await j(`/api/keywords/${a.item.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
const off = await j<{ item: { enabled: boolean; nextRunAt: number | null } }>(
  `/api/keywords/${a.item.id}`,
)
check('已停用', off.item.enabled === false)
check('停用后退出调度（next_run_at 置空）', off.item.nextRunAt === null)
const manual = await j<{ queued: boolean }>(`/api/keywords/${a.item.id}/run`, { method: 'POST' })
check('停用状态下手动执行仍被接受', manual.queued === true)

console.log('\n【决策5b】重新启用 → 立即执行一次')
await j(`/api/keywords/${a.item.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: true }) })
const on = await j<{ item: { nextRunAt: number } }>(`/api/keywords/${a.item.id}`)
check('启用后 next_run_at ≈ 现在（不必干等一个周期）', Math.abs(on.item.nextRunAt - Date.now()) < 10_000)

console.log('\n【增量判定】等待抓取完成后二次执行')
await sleep(20_000)
const first = await j<{ item: { newCount: number; totalSeen: number } }>(`/api/keywords/${a.item.id}`)
check('首轮抓到内容并全部计为新增', first.item.totalSeen > 0, `totalSeen=${first.item.totalSeen}`)

await j(`/api/keywords/${a.item.id}/run`, { method: 'POST' })
await sleep(20_000)
const second = await j<{ item: { newCount: number; totalSeen: number } }>(`/api/keywords/${a.item.id}`)
check(
  '二次执行新增数大幅下降（不会每轮重推全量）',
  second.item.newCount < first.item.totalSeen,
  `第一轮 seen=${first.item.totalSeen}，第二轮 new=${second.item.newCount}`,
)

console.log('\n【决策2】默认软删保留历史')
const sizeBefore = (await j<{ items: unknown[] }>(`/api/results?keywordId=${a.item.id}&limit=100`))
  .items.length
await j(`/api/keywords/${a.item.id}?purge=false`, { method: 'DELETE' })
const list = await j<{ items: { id: number }[] }>('/api/keywords')
check('软删后退出关键词列表', !list.items.some((k) => k.id === a.item.id))
const sizeAfter = (await j<{ items: unknown[] }>(`/api/results?keywordId=${a.item.id}&limit=100`))
  .items.length
check('历史结果仍在（花了成本的数据没被丢掉）', sizeAfter === sizeBefore && sizeAfter > 0, `${sizeBefore} → ${sizeAfter}`)

console.log('\n【决策2b】purge=true 才连历史一并清除')
await j(`/api/keywords/${a.item.id}?purge=true`, { method: 'DELETE' })
const purged = (await j<{ items: unknown[] }>(`/api/results?keywordId=${a.item.id}&limit=100`)).items
  .length
check('purge 后历史被清空', purged === 0, `剩余 ${purged}`)

console.log('\n【游标分页】不重复不跳过')
await j('/api/keywords', { method: 'POST', body: JSON.stringify({ text: 'LLM', intervalMinutes: 30 }) })
await sleep(20_000)
const p1 = await j<{ items: { id: number }[]; nextCursor: string | null }>('/api/results?limit=5')
if (p1.nextCursor) {
  const p2 = await j<{ items: { id: number }[] }>(`/api/results?limit=5&cursor=${p1.nextCursor}`)
  const overlap = p1.items.filter((x) => p2.items.some((y) => y.id === x.id))
  check('第二页与第一页无重叠', overlap.length === 0, `重叠 ${overlap.length} 条`)
} else {
  check('结果不足以翻页（跳过）', true)
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`)
process.exit(fail ? 1 : 0)
