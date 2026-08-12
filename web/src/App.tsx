import { useCallback, useEffect, useState } from 'react'
import { SearchPage } from './pages/SearchPage'
import { KeywordsPage } from './pages/KeywordsPage'
import { api } from './api'
import type { ServerMessage, Usage } from './types'

type Tab = 'search' | 'keywords'

interface Toast {
  id: number
  text: string
  items: { title: string; url: string }[]
}

export function App() {
  const [tab, setTab] = useState<Tab>('search')
  const [toasts, setToasts] = useState<Toast[]>([])
  const [usage, setUsage] = useState<Usage | null>(null)

  /** 定时抓取有新增时的推送。无新增时服务端根本不发，避免打扰。 */
  const onMessage = useCallback((m: ServerMessage) => {
    // 每次查询结束刷一次预算 —— 花掉的钱要当场看得见，不是等到月底账单
    if (m.type === 'search:done') void api.usage().then(setUsage).catch(() => {})
    if (m.type !== 'keyword:update') return
    const toast: Toast = {
      id: Date.now(),
      text: `「${m.keywordText}」有 ${m.newCount} 条新内容`,
      items: m.topItems.map((i) => ({ title: i.title, url: i.url })),
    }
    setToasts((t) => [...t, toast])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== toast.id)), 12_000)
  }, [])

  useEffect(() => {
    void api.usage().then(setUsage).catch(() => {})
  }, [])

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/85 backdrop-blur dark:border-slate-800 dark:bg-slate-950/85">
        <div className="mx-auto flex max-w-5xl items-center gap-1 px-4 py-3">
          <span className="mr-4 font-semibold">AI 热点查询</span>
          <button
            onClick={() => setTab('search')}
            className={`rounded px-3 py-1.5 text-sm ${
              tab === 'search'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
            }`}
          >
            搜索
          </button>
          <button
            onClick={() => setTab('keywords')}
            className={`rounded px-3 py-1.5 text-sm ${
              tab === 'keywords'
                ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
            }`}
          >
            关键词
          </button>

          {usage && <BudgetBadge usage={usage} />}
        </div>
      </header>

      {/* SearchPage 持有 WS 连接；切到关键词页时用 hidden 保留连接与结果，不卸载 */}
      <div className={tab === 'search' ? '' : 'hidden'}>
        <SearchPage onMessage={onMessage} />
      </div>
      <div className={tab === 'keywords' ? '' : 'hidden'}>
        <KeywordsPage />
      </div>

      <div className="fixed bottom-4 right-4 z-20 flex w-80 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className="rounded-lg border border-slate-200 bg-white p-3 shadow-lg dark:border-slate-700 dark:bg-slate-900"
          >
            <p className="mb-1 text-sm font-medium">{t.text}</p>
            <ul className="space-y-0.5">
              {t.items.map((i) => (
                <li key={i.url} className="truncate text-xs text-slate-500">
                  <a href={i.url} target="_blank" rel="noopener noreferrer" className="hover:underline">
                    {i.title}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  )
}

/** 今日花销 / 每日上限。降级时直接说明原因，而不是让用户猜 AI 去哪了。 */
function BudgetBadge({ usage }: { usage: Usage }) {
  const { budget, available, reasonText } = usage
  const ratio = budget.dailyUsd > 0 ? budget.spentTodayUsd / budget.dailyUsd : 0
  return (
    <span
      title={
        reasonText ??
        `今日 $${budget.spentTodayUsd.toFixed(4)} / 上限 $${budget.dailyUsd}｜近 30 天 $${usage.total.costUsd.toFixed(3)}、${usage.total.calls} 次调用`
      }
      className={`ml-auto rounded px-2 py-1 text-xs tabular-nums ${
        !available
          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
          : ratio > 0.8
            ? 'bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300'
            : 'text-slate-500 dark:text-slate-400'
      }`}
    >
      {available ? `AI $${budget.spentTodayUsd.toFixed(3)} / ${budget.dailyUsd}` : 'AI 降级中'}
    </span>
  )
}
