import { useCallback, useState } from 'react'
import { SearchPage } from './pages/SearchPage'
import { KeywordsPage } from './pages/KeywordsPage'
import type { ServerMessage } from './types'

type Tab = 'search' | 'keywords'

interface Toast {
  id: number
  text: string
  items: { title: string; url: string }[]
}

export function App() {
  const [tab, setTab] = useState<Tab>('search')
  const [toasts, setToasts] = useState<Toast[]>([])

  /** 定时抓取有新增时的推送。无新增时服务端根本不发，避免打扰。 */
  const onMessage = useCallback((m: ServerMessage) => {
    if (m.type !== 'keyword:update') return
    const toast: Toast = {
      id: Date.now(),
      text: `「${m.keywordText}」有 ${m.newCount} 条新内容`,
      items: m.topItems.map((i) => ({ title: i.title, url: i.url })),
    }
    setToasts((t) => [...t, toast])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== toast.id)), 12_000)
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
