import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api } from './api'
import {
  BellIcon,
  ExternalLinkIcon,
  LoaderIcon,
  MoonIcon,
  RadarIcon,
  ActivityIcon,
  SearchIcon,
  SignalIcon,
  SparklesIcon,
  SunIcon,
  XIcon,
} from './components/Icons'
import type { ConnState } from './hooks/useWebSocket'
import { KeywordsPage } from './pages/KeywordsPage'
import { SearchPage } from './pages/SearchPage'
import { ProvidersPage } from './pages/ProvidersPage'
import type { ServerMessage, Usage } from './types'

type Tab = 'search' | 'keywords' | 'providers'
type Theme = 'light' | 'dark'

interface Toast {
  id: number
  text: string
  replayed?: boolean
  items: { title: string; url: string }[]
}

export function App() {
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>('search')
  const [toasts, setToasts] = useState<Toast[]>([])
  const [usage, setUsage] = useState<Usage | null>(null)
  const [connection, setConnection] = useState<ConnState>('connecting')
  const [theme, setTheme] = useState<Theme>(() => initialTheme())

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    document.documentElement.style.colorScheme = theme
    try {
      localStorage.setItem('ai-hotspot:theme', theme)
    } catch {
      /* storage 不可用时，本次会话的主题仍然有效。 */
    }
  }, [theme])

  /** 定时抓取有新增时的推送；断线补回的事件沿用同一展示路径。 */
  const onMessage = useCallback(
    (message: ServerMessage) => {
      if (message.type === 'search:done') void api.usage().then(setUsage).catch(() => {})
      if (message.type !== 'keyword:update') return

      void qc.invalidateQueries({ queryKey: ['keywords'] })
      const toast: Toast = {
        id: message.eventId,
        text: `「${message.keywordText}」有 ${message.newCount} 条新内容`,
        replayed: message.replayed,
        items: message.topItems.map((item) => ({ title: item.title, url: item.url })),
      }
      setToasts((current) => {
        if (current.some((item) => item.id === toast.id)) return current
        return [...current, toast].slice(-4)
      })
      window.setTimeout(
        () => setToasts((current) => current.filter((item) => item.id !== toast.id)),
        message.replayed ? 16_000 : 12_000,
      )
    },
    [qc],
  )

  useEffect(() => {
    void api.usage().then(setUsage).catch(() => {})
  }, [])

  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900 transition-colors dark:bg-slate-950 dark:text-slate-100">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:text-slate-950">
        跳到主要内容
      </a>

      <header className="sticky top-0 z-50 border-b border-slate-200/80 bg-white/85 backdrop-blur-xl dark:border-white/10 dark:bg-slate-950/82">
        <div className="mx-auto flex min-h-16 max-w-7xl items-center gap-3 px-4 sm:px-6 lg:px-8">
          <button type="button" onClick={() => setTab('search')} className="group mr-1 flex min-h-11 items-center gap-2.5 rounded-xl text-left" aria-label="返回搜索页">
            <span className="grid size-9 place-items-center rounded-xl bg-slate-950 text-amber-300 shadow-lg shadow-slate-950/15 transition group-hover:rotate-6 dark:bg-white dark:text-slate-950">
              <RadarIcon size={20} />
            </span>
            <span className="hidden sm:block"><span className="block text-sm font-bold tracking-tight text-slate-950 dark:text-white">AI 热点查询</span><span className="block text-[0.62rem] font-semibold tracking-[0.16em] text-slate-400 uppercase">Live intelligence</span></span>
          </button>

          <nav className="flex items-center rounded-xl bg-slate-100 p-1 dark:bg-white/5" aria-label="主导航">
            <NavButton active={tab === 'search'} onClick={() => setTab('search')} icon={<SearchIcon size={17} />} label="搜索" />
            <NavButton active={tab === 'keywords'} onClick={() => setTab('keywords')} icon={<SignalIcon size={17} />} label="关键词" />
            <NavButton active={tab === 'providers'} onClick={() => setTab('providers')} icon={<ActivityIcon size={17} />} label="源状态" />
          </nav>

          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            <ConnectionBadge state={connection} />
            {usage && <BudgetBadge usage={usage} />}
            <button type="button" onClick={() => setTheme((value) => value === 'dark' ? 'light' : 'dark')} className="m4-icon-button" aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} title={theme === 'dark' ? '浅色主题' : '深色主题'}>
              {theme === 'dark' ? <SunIcon size={18} /> : <MoonIcon size={18} />}
            </button>
          </div>
        </div>
      </header>

      <div id="main-content">
        {/* SearchPage 持有唯一 WS 连接；隐藏而不卸载，切页后搜索状态与通知通道都保留。 */}
        <div className={tab === 'search' ? '' : 'hidden'}>
          <SearchPage onMessage={onMessage} onConnectionState={setConnection} />
        </div>
        <div className={tab === 'keywords' ? '' : 'hidden'}>
          <KeywordsPage />
        </div>
        <div className={tab === 'providers' ? '' : 'hidden'}>
          <ProvidersPage />
        </div>
      </div>

      <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[70] flex flex-col items-end gap-2 sm:left-auto sm:w-[24rem]" aria-live="polite" aria-atomic="false">
        {toasts.map((toast) => (
          <article key={toast.id} className="m4-update-toast pointer-events-auto w-full overflow-hidden rounded-2xl border border-slate-200/80 bg-white/96 shadow-2xl shadow-slate-950/15 backdrop-blur-xl dark:border-white/10 dark:bg-slate-900/96">
            <div className="flex items-start gap-3 p-4">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-amber-400/15 text-amber-700 dark:text-amber-300"><BellIcon size={19} /></span>
              <div className="min-w-0 flex-1">
                {toast.replayed && <p className="mb-1 text-[0.65rem] font-bold tracking-[0.16em] text-indigo-600 uppercase dark:text-indigo-300">离线期间更新</p>}
                <p className="text-sm font-semibold text-slate-950 dark:text-white">{toast.text}</p>
                {toast.items.length > 0 && <ul className="mt-2 space-y-1.5">{toast.items.map((item) => <li key={item.url}><a href={item.url} target="_blank" rel="noopener noreferrer" className="group flex min-h-7 items-center gap-2 text-xs text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-300"><span className="min-w-0 flex-1 truncate">{item.title}</span><ExternalLinkIcon size={13} className="shrink-0 opacity-0 transition group-hover:opacity-100" /></a></li>)}</ul>}
              </div>
              <button type="button" onClick={() => setToasts((current) => current.filter((item) => item.id !== toast.id))} className="m4-icon-button h-9 min-h-9 w-9 min-w-9" aria-label="关闭通知"><XIcon size={15} /></button>
            </div>
          </article>
        ))}
      </div>
    </div>
  )
}

function NavButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: ReactNode; label: string }) {
  return <button type="button" onClick={onClick} aria-current={active ? 'page' : undefined} aria-label={label} title={label} className={`inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg px-2.5 text-sm font-semibold transition duration-200 sm:px-3 ${active ? 'bg-white text-slate-950 shadow-sm dark:bg-white/10 dark:text-white' : 'text-slate-500 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'}`}>{icon}<span className="hidden min-[520px]:inline">{label}</span></button>
}

function ConnectionBadge({ state }: { state: ConnState }) {
  const config = state === 'open' ? { text: '实时在线', cls: 'is-open', icon: <span className="m4-live-dot" /> } : state === 'connecting' ? { text: '正在连接', cls: 'is-connecting', icon: <LoaderIcon className="animate-spin" size={14} /> } : { text: '等待重连', cls: 'is-closed', icon: <SignalIcon size={14} /> }
  return <span className={`m4-connection ${config.cls}`} title={state === 'open' ? 'WebSocket 已连接，定时更新会实时送达' : '实时通道断开后会指数退避自动重连，并补回错过的更新'}>{config.icon}<span className="hidden lg:inline">{config.text}</span></span>
}

/** 今日花销 / 每日上限。降级时直接说明原因，而不是让用户猜 AI 去哪了。 */
function BudgetBadge({ usage }: { usage: Usage }) {
  const { budget, available, reasonText } = usage
  const ratio = budget.dailyUsd > 0 ? budget.spentTodayUsd / budget.dailyUsd : 0
  return <span title={reasonText ?? `今日 $${budget.spentTodayUsd.toFixed(4)} / 上限 $${budget.dailyUsd}｜近 30 天 $${usage.total.costUsd.toFixed(3)}、${usage.total.calls} 次调用`} className={`hidden min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold tabular-nums md:inline-flex ${!available ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300' : ratio > 0.8 ? 'bg-orange-500/10 text-orange-700 dark:text-orange-300' : 'text-slate-500 dark:text-slate-400'}`}>{available ? <SparklesIcon size={14} /> : <SignalIcon size={14} />}{available ? `$${budget.spentTodayUsd.toFixed(3)} / ${budget.dailyUsd}` : 'AI 降级'}</span>
}

function initialTheme(): Theme {
  try {
    const stored = localStorage.getItem('ai-hotspot:theme')
    if (stored === 'light' || stored === 'dark') return stored
  } catch {
    /* ignore */
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}
