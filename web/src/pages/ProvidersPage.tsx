import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import {
  ActivityIcon,
  AlertIcon,
  CheckIcon,
  ClockIcon,
  DatabaseIcon,
  LoaderIcon,
  RefreshIcon,
  ShieldIcon,
  SignalIcon,
} from '../components/Icons'
import { SOURCE_COLOR, SOURCE_LABEL, type ProviderInfo } from '../types'

type HealthTone = 'healthy' | 'warning' | 'down' | 'idle'

export function ProvidersPage() {
  const query = useQuery({
    queryKey: ['providers'],
    queryFn: api.providers,
    refetchInterval: 30_000,
  })
  const items = query.data ?? []
  const counts = items.reduce(
    (current, item) => {
      current[toneOf(item)]++
      return current
    },
    { healthy: 0, warning: 0, down: 0, idle: 0 } as Record<HealthTone, number>,
  )

  return (
    <main className="m5-providers relative isolate overflow-hidden px-4 py-6 sm:px-6 lg:px-8 lg:py-10">
      <span className="m4-ambient m4-ambient-indigo -z-10" />
      <div className="mx-auto max-w-7xl">
        <section className="overflow-hidden rounded-3xl bg-slate-950 px-5 py-7 text-white shadow-2xl shadow-slate-950/15 sm:px-7 lg:px-9 lg:py-9 dark:border dark:border-white/10">
          <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(24rem,.9fr)] lg:items-end">
            <div>
              <p className="text-[0.68rem] font-bold tracking-[0.22em] text-emerald-300 uppercase">Provider operations</p>
              <h1 className="mt-3 max-w-3xl text-3xl font-semibold tracking-tight sm:text-4xl">数据源运行状态</h1>
              <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-300 sm:text-base">
                一眼确认熔断、连续空结果、最近成功时间与剩余配额。页面每 30 秒自动刷新。
              </p>
              <button
                type="button"
                onClick={() => void query.refetch()}
                disabled={query.isFetching}
                className="mt-6 inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-white px-4 text-sm font-semibold text-slate-950 transition hover:bg-slate-100 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {query.isFetching ? <LoaderIcon className="animate-spin" size={17} /> : <RefreshIcon size={17} />}
                {query.isFetching ? '正在刷新…' : '立即刷新'}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
              <HealthMetric label="正常" value={counts.healthy} tone="healthy" icon={<CheckIcon size={18} />} />
              <HealthMetric label="需关注" value={counts.warning} tone="warning" icon={<AlertIcon size={18} />} />
              <HealthMetric label="熔断" value={counts.down} tone="down" icon={<SignalIcon size={18} />} />
              <HealthMetric label="待首次运行" value={counts.idle} tone="idle" icon={<ClockIcon size={18} />} />
            </div>
          </div>
        </section>

        {query.isLoading ? (
          <ProviderSkeleton />
        ) : query.isError ? (
          <section className="m4-surface mt-6 grid min-h-72 place-items-center px-5 py-12 text-center">
            <div>
              <span className="mx-auto grid size-14 place-items-center rounded-2xl bg-rose-500/10 text-rose-600 dark:text-rose-300"><AlertIcon /></span>
              <h2 className="mt-4 text-lg font-semibold">源状态加载失败</h2>
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">请确认后端服务可用，然后重试。</p>
              <button type="button" onClick={() => void query.refetch()} className="m4-secondary-button mt-5"><RefreshIcon size={17} />重试</button>
            </div>
          </section>
        ) : (
          <section className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-live="polite">
            {items.map((provider, index) => <ProviderCard key={provider.id} provider={provider} index={index} />)}
          </section>
        )}

        <section className="mt-6 grid gap-4 lg:grid-cols-3">
          <Explainer icon={<ShieldIcon />} title="熔断保护" detail="连续失败达到阈值后暂停请求 30 分钟，避免上游故障继续消耗配额。" />
          <Explainer icon={<ActivityIcon />} title="静默失效检测" detail="解析器连续返回 0 条会累计告警；快照测试则在上线前守住字段改版。" />
          <Explainer icon={<DatabaseIcon />} title="缓存降级" detail="配额耗尽或源暂时不可用时优先返回过期缓存，单个源不会拖垮整次查询。" />
        </section>
      </div>
    </main>
  )
}

function ProviderCard({ provider, index }: { provider: ProviderInfo; index: number }) {
  const tone = toneOf(provider)
  const status = statusOf(provider, tone)
  const quota = quotaLabel(provider)
  return (
    <article className="m5-provider-card m4-surface overflow-hidden p-5" style={{ '--m5-provider-index': index } as React.CSSProperties}>
      <div className="flex items-start gap-3">
        <span className={`grid size-11 shrink-0 place-items-center rounded-2xl text-sm font-bold ${SOURCE_COLOR[provider.id] ?? 'bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-slate-200'}`}>
          {(SOURCE_LABEL[provider.id] ?? provider.name).slice(0, 3)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-slate-950 dark:text-white">{provider.name}</h2>
            <span className={`m5-health-pill is-${tone}`}><span className="m5-health-dot" />{status}</span>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {provider.kind === 'api' ? '公开 API' : '受限接口'} · {languageLabel(provider.language)} · 权威度 {Math.round(provider.authority * 100)}
          </p>
        </div>
      </div>

      <dl className="mt-5 grid grid-cols-2 gap-3 text-sm">
        <Stat label="最近成功" value={formatTime(provider.lastOkAt)} />
        <Stat label="上次结果" value={provider.lastResultCount == null ? '尚无数据' : `${provider.lastResultCount} 条`} />
        <Stat label="剩余配额" value={quota} />
        <Stat label="硬超时" value={`${(provider.timeoutMs / 1000).toFixed(0)} 秒`} />
      </dl>

      <div className="mt-4 flex flex-wrap gap-2">
        {provider.capabilities.map((capability) => (
          <span key={capability} className="m4-chip">{capability === 'search' ? '关键词搜索' : '热榜'}</span>
        ))}
        {provider.zeroStreak > 0 && <span className="m4-chip border-amber-300/70 bg-amber-500/10 text-amber-700 dark:text-amber-300">连续空结果 {provider.zeroStreak}</span>}
        {provider.failCount > 0 && <span className="m4-chip border-rose-300/70 bg-rose-500/10 text-rose-700 dark:text-rose-300">连续失败 {provider.failCount}</span>}
      </div>

      {provider.lastError && (
        <div className="mt-4 rounded-xl border border-rose-200/70 bg-rose-500/6 px-3 py-2.5 text-xs leading-5 text-rose-800 dark:border-rose-400/15 dark:text-rose-200">
          <p className="font-semibold">最近错误</p>
          <p className="mt-0.5 break-words opacity-85">{provider.lastError}</p>
        </div>
      )}
    </article>
  )
}

function HealthMetric({ label, value, tone, icon }: { label: string; value: number; tone: HealthTone; icon: React.ReactNode }) {
  return <div className="rounded-2xl border border-white/10 bg-white/[0.06] p-3.5 backdrop-blur-sm"><span className={`m5-metric-icon is-${tone}`}>{icon}</span><p className="mt-3 text-2xl font-semibold tabular-nums">{value}</p><p className="mt-0.5 text-xs text-slate-400">{label}</p></div>
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="rounded-xl bg-slate-50 px-3 py-2.5 dark:bg-white/[0.035]"><dt className="text-[0.68rem] font-semibold tracking-wide text-slate-400 uppercase">{label}</dt><dd className="mt-1 font-medium text-slate-800 tabular-nums dark:text-slate-200">{value}</dd></div>
}

function Explainer({ icon, title, detail }: { icon: React.ReactNode; title: string; detail: string }) {
  return <article className="m4-surface flex gap-3 p-4"><span className="grid size-10 shrink-0 place-items-center rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">{icon}</span><div><h2 className="text-sm font-semibold text-slate-950 dark:text-white">{title}</h2><p className="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">{detail}</p></div></article>
}

function ProviderSkeleton() {
  return <section className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">{Array.from({ length: 6 }, (_, index) => <div key={index} className="m4-surface p-5"><div className="flex gap-3"><span className="m4-skeleton size-11 rounded-2xl" /><div className="flex-1 space-y-2"><span className="m4-skeleton block h-5 w-32 rounded" /><span className="m4-skeleton block h-3 w-48 max-w-full rounded" /></div></div><div className="mt-5 grid grid-cols-2 gap-3">{Array.from({ length: 4 }, (_, item) => <span key={item} className="m4-skeleton h-14 rounded-xl" />)}</div></div>)}</section>
}

function toneOf(provider: ProviderInfo): HealthTone {
  if (provider.circuitOpenUntil && provider.circuitOpenUntil > Date.now()) return 'down'
  if (provider.failCount > 0 || provider.zeroStreak > 0 || provider.lastError) return 'warning'
  if (provider.lastOkAt) return 'healthy'
  return 'idle'
}

function statusOf(provider: ProviderInfo, tone: HealthTone): string {
  if (tone === 'down') return `熔断至 ${formatClock(provider.circuitOpenUntil)}`
  if (tone === 'warning') return provider.failCount > 0 ? '请求异常' : '空结果告警'
  if (tone === 'healthy') return '运行正常'
  return '等待首次运行'
}

function formatTime(timestamp: number | null): string {
  if (!timestamp) return '尚未成功'
  return new Date(timestamp).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function formatClock(timestamp: number | null): string {
  if (!timestamp) return '未知'
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function languageLabel(language: string): string {
  return language === 'zh' ? '中文' : language === 'en' ? '英文' : '双语'
}

function quotaLabel(provider: ProviderInfo): string {
  return `${provider.quotaRemaining} 次/当前分钟`
}
