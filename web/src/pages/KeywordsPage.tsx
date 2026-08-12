import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import type { Keyword } from '../types'

const MIN_INTERVAL = 30

function fmt(ts: number | null): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

export function KeywordsPage() {
  const qc = useQueryClient()
  const [text, setText] = useState('')
  const [interval, setInterval] = useState(60)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)
  const [highlight, setHighlight] = useState<number | null>(null)

  const { data: keywords = [], isLoading } = useQuery({
    queryKey: ['keywords'],
    queryFn: api.listKeywords,
    refetchInterval: 30_000,
  })

  const invalidate = () => qc.invalidateQueries({ queryKey: ['keywords'] })

  const create = useMutation({
    mutationFn: () => api.createKeyword({ text, intervalMinutes: interval }),
    onSuccess: (r) => {
      // 决策1：重复不报错，而是定位到既有项并高亮
      if (r.duplicate) {
        setNotice(`「${r.item.text}」已在列表中`)
        setHighlight(r.item.id)
        setTimeout(() => setHighlight(null), 2500)
      } else {
        setNotice(null)
      }
      setText('')
      invalidate()
    },
    onError: (e: Error) => setNotice(e.message),
  })

  const update = useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Partial<Keyword> }) =>
      api.updateKeyword(id, patch),
    onSuccess: invalidate,
    onError: (e: Error) => setNotice(e.message),
  })

  const remove = useMutation({
    mutationFn: ({ id, purge }: { id: number; purge: boolean }) => api.deleteKeyword(id, purge),
    onSuccess: invalidate,
  })

  const runNow = useMutation({
    mutationFn: (id: number) => api.runKeyword(id),
    onSuccess: (r) => {
      setNotice(r.queued ? '已加入队列，抓取完成后会推送' : '该关键词已有任务在排队')
      invalidate()
    },
  })

  const batch = useMutation({
    mutationFn: ({ action }: { action: 'enable' | 'disable' | 'delete' }) =>
      api.batchKeywords([...selected], action),
    onSuccess: (r) => {
      setNotice(`已处理 ${r.affected} 项`)
      setSelected(new Set())
      invalidate()
    },
  })

  const toggleSel = (id: number) =>
    setSelected((prev) => {
      const n = new Set(prev)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })

  const handleDelete = (kw: Keyword) => {
    // 决策2：区分「仅删关键词」与「连同历史数据」。后者不可逆，必须二次确认。
    const purge = confirm(
      `删除「${kw.text}」\n\n` +
        `确定 = 连同 ${kw.totalSeen} 条历史结果一并永久删除（不可恢复）\n` +
        `取消 = 仅移出列表，历史保留、仍可站内检索`,
    )
    if (purge && !confirm('历史数据将永久丢失，确认继续？')) return
    remove.mutate({ id: kw.id, purge })
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <div className="mb-4 flex flex-wrap gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && text.trim() && create.mutate()}
          placeholder="添加关注的关键词"
          className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 outline-none focus:border-slate-500 dark:border-slate-700 dark:bg-slate-900"
        />
        <label className="flex items-center gap-1.5 text-sm text-slate-600 dark:text-slate-400">
          每
          <input
            type="number"
            min={MIN_INTERVAL}
            value={interval}
            onChange={(e) => setInterval(Number(e.target.value))}
            className="w-20 rounded border border-slate-300 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
          />
          分钟
        </label>
        <button
          onClick={() => create.mutate()}
          disabled={!text.trim() || create.isPending}
          className="rounded-lg bg-slate-900 px-5 py-2 font-medium text-white disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900"
        >
          添加
        </button>
      </div>

      <p className="mb-3 text-xs text-slate-500">
        最小间隔 {MIN_INTERVAL} 分钟——更短会显著抬高被封禁的风险。
      </p>

      {notice && (
        <div className="mb-3 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800 dark:bg-blue-950 dark:text-blue-300">
          {notice}
        </div>
      )}

      {selected.size > 0 && (
        <div className="mb-3 flex items-center gap-2 rounded-lg bg-slate-100 px-3 py-2 text-sm dark:bg-slate-800">
          <span>已选 {selected.size} 项</span>
          <button onClick={() => batch.mutate({ action: 'enable' })} className="rounded bg-white px-2 py-1 dark:bg-slate-700">
            批量启用
          </button>
          <button onClick={() => batch.mutate({ action: 'disable' })} className="rounded bg-white px-2 py-1 dark:bg-slate-700">
            批量停用
          </button>
          <button
            onClick={() => confirm(`软删除 ${selected.size} 个关键词？历史数据会保留。`) && batch.mutate({ action: 'delete' })}
            className="rounded bg-white px-2 py-1 text-red-600 dark:bg-slate-700"
          >
            批量删除
          </button>
        </div>
      )}

      {isLoading ? (
        <p className="py-10 text-center text-sm text-slate-400">加载中…</p>
      ) : keywords.length === 0 ? (
        <p className="py-16 text-center text-sm text-slate-400">还没有关注的关键词</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs text-slate-500 dark:bg-slate-900">
              <tr>
                <th className="w-8 px-3 py-2"></th>
                <th className="px-3 py-2">关键词</th>
                <th className="px-3 py-2">启用</th>
                <th className="px-3 py-2">间隔</th>
                <th className="px-3 py-2">上次执行</th>
                <th className="px-3 py-2">下次</th>
                <th className="px-3 py-2">新增</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {keywords.map((kw) => (
                <tr
                  key={kw.id}
                  className={`border-t border-slate-200 dark:border-slate-800 ${
                    highlight === kw.id ? 'bg-yellow-100 dark:bg-yellow-950' : ''
                  } ${kw.enabled ? '' : 'opacity-55'}`}
                >
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      checked={selected.has(kw.id)}
                      onChange={() => toggleSel(kw.id)}
                    />
                  </td>
                  <td className="px-3 py-2 font-medium">{kw.text}</td>
                  <td className="px-3 py-2">
                    <button
                      onClick={() => update.mutate({ id: kw.id, patch: { enabled: !kw.enabled } })}
                      className={`h-5 w-9 rounded-full transition-colors ${
                        kw.enabled ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'
                      }`}
                      title={kw.enabled ? '点击停用（历史保留，仍可手动执行）' : '点击启用（立即执行一次）'}
                    >
                      <span
                        className={`block h-4 w-4 rounded-full bg-white transition-transform ${
                          kw.enabled ? 'translate-x-4.5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="number"
                      min={MIN_INTERVAL}
                      defaultValue={kw.intervalMinutes}
                      onBlur={(e) => {
                        const v = Number(e.target.value)
                        if (v !== kw.intervalMinutes && v >= MIN_INTERVAL) {
                          update.mutate({ id: kw.id, patch: { intervalMinutes: v } })
                        }
                      }}
                      className="w-16 rounded border border-slate-200 bg-transparent px-1.5 py-1 dark:border-slate-700"
                    />
                    <span className="ml-1 text-xs text-slate-400">分</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-500">{fmt(kw.lastRunAt)}</td>
                  <td className="px-3 py-2 text-xs text-slate-500">
                    {kw.enabled ? fmt(kw.nextRunAt) : '已停用'}
                  </td>
                  <td className="px-3 py-2">
                    {kw.newCount > 0 ? (
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                        +{kw.newCount}
                      </span>
                    ) : (
                      <span className="text-xs text-slate-400">—</span>
                    )}
                    <span className="ml-1 text-xs text-slate-400">/ {kw.totalSeen}</span>
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {/* 决策4：停用状态下手动触发仍然允许 */}
                    <button
                      onClick={() => runNow.mutate(kw.id)}
                      className="rounded px-2 py-1 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                    >
                      立即执行
                    </button>
                    <button
                      onClick={() => handleDelete(kw)}
                      className="rounded px-2 py-1 text-xs text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
