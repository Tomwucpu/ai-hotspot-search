import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import {
  AlertIcon,
  BellIcon,
  BellOffIcon,
  CheckIcon,
  ClockIcon,
  DatabaseIcon,
  LoaderIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RadarIcon,
  SearchIcon,
  SignalIcon,
  SlidersIcon,
  TagIcon,
  TrashIcon,
  XIcon,
} from '../components/Icons'
import { SOURCE_LABEL, type Keyword } from '../types'

const MIN_INTERVAL = 30
const PROVIDERS = ['hackernews', 'juejin', 'bing', 'arxiv', 'bilibili', '36kr'] as const

interface KeywordDraft {
  text: string
  intervalMinutes: number
  enabled: boolean
  providers: string[]
  allProviders: boolean
  notify: boolean
  note: string
  tagsText: string
}

interface Notice {
  tone: 'success' | 'info' | 'error'
  text: string
}

interface DeleteRequest {
  keyword: Keyword
  purge: boolean
  confirmed: boolean
}

function blankDraft(): KeywordDraft {
  return {
    text: '',
    intervalMinutes: 60,
    enabled: true,
    providers: [],
    allProviders: true,
    notify: true,
    note: '',
    tagsText: '',
  }
}

function draftOf(keyword: Keyword): KeywordDraft {
  return {
    text: keyword.text,
    intervalMinutes: keyword.intervalMinutes,
    enabled: keyword.enabled,
    providers: keyword.providers ?? [],
    allProviders: keyword.providers === null,
    notify: keyword.notify,
    note: keyword.note ?? '',
    tagsText: keyword.tags.join('，'),
  }
}

export function KeywordsPage() {
  const qc = useQueryClient()
  const [draft, setDraft] = useState<KeywordDraft>(blankDraft)
  const [showComposer, setShowComposer] = useState(true)
  const [editing, setEditing] = useState<Keyword | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [notice, setNotice] = useState<Notice | null>(null)
  const [highlight, setHighlight] = useState<number | null>(null)
  const [filter, setFilter] = useState('')
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null)
  const rowRefs = useRef(new Map<number, HTMLElement>())

  const { data: keywords = [], isLoading, isError } = useQuery({
    queryKey: ['keywords'],
    queryFn: api.listKeywords,
    refetchInterval: (query) =>
      query.state.data?.some((keyword) => keyword.job?.status === 'running') ? 2_000 : 10_000,
  })

  useEffect(() => {
    setSelected((current) => new Set([...current].filter((id) => keywords.some((kw) => kw.id === id))))
  }, [keywords])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), notice.tone === 'error' ? 8_000 : 5_000)
    return () => clearTimeout(timer)
  }, [notice])

  const focusRow = useCallback((id: number) => {
    setHighlight(id)
    window.setTimeout(() => rowRefs.current.get(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80)
    window.setTimeout(() => setHighlight(null), 3_000)
  }, [])

  const invalidate = () => qc.invalidateQueries({ queryKey: ['keywords'] })

  const create = useMutation({
    mutationFn: () => api.createKeyword(toPayload(draft)),
    onSuccess: (result) => {
      if (result.duplicate) {
        setNotice({ tone: 'info', text: `「${result.item.text}」已在关注列表中，已为你定位。` })
        setFilter('')
        focusRow(result.item.id)
      } else {
        setNotice({ tone: 'success', text: `已关注「${result.item.text}」，首次抓取会立即进入队列。` })
      }
      setDraft(blankDraft())
      void invalidate()
    },
    onError: (error: Error) => setNotice({ tone: 'error', text: error.message }),
  })

  const update = useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Partial<Keyword> }) => api.updateKeyword(id, patch),
    onSuccess: (item) => {
      setNotice({ tone: 'success', text: `「${item.text}」的配置已更新。` })
      setEditing(null)
      void invalidate()
    },
    onError: (error: Error) => setNotice({ tone: 'error', text: error.message }),
  })

  const remove = useMutation({
    mutationFn: ({ id, purge }: { id: number; purge: boolean }) => api.deleteKeyword(id, purge),
    onSuccess: (result) => {
      setNotice({
        tone: 'success',
        text: result.purged ? '关键词与历史数据已永久删除。' : '关键词已移出列表，历史结果仍可站内检索。',
      })
      setDeleteRequest(null)
      void invalidate()
    },
    onError: (error: Error) => setNotice({ tone: 'error', text: error.message }),
  })

  const runNow = useMutation({
    mutationFn: (id: number) => api.runKeyword(id),
    onSuccess: (result) => {
      setNotice({
        tone: 'info',
        text: result.queued ? '已加入抓取队列，完成后会更新新增数。' : '该关键词已有任务在队列中。',
      })
      void invalidate()
    },
    onError: (error: Error) => setNotice({ tone: 'error', text: error.message }),
  })

  const batch = useMutation({
    mutationFn: (action: 'enable' | 'disable' | 'delete') => api.batchKeywords([...selected], action),
    onSuccess: (result, action) => {
      const actionText = { enable: '启用', disable: '停用', delete: '移出列表' }[action]
      setNotice({ tone: 'success', text: `已${actionText} ${result.affected} 个关键词。` })
      setSelected(new Set())
      void invalidate()
    },
    onError: (error: Error) => setNotice({ tone: 'error', text: error.message }),
  })

  const visible = useMemo(() => {
    const query = filter.trim().toLocaleLowerCase()
    if (!query) return keywords
    return keywords.filter((keyword) =>
      [keyword.text, keyword.note ?? '', ...keyword.tags, ...(keyword.providers ?? [])]
        .join('\n')
        .toLocaleLowerCase()
        .includes(query),
    )
  }, [filter, keywords])

  const enabledCount = keywords.filter((keyword) => keyword.enabled).length
  const runningCount = keywords.filter((keyword) => keyword.job?.status === 'pending' || keyword.job?.status === 'running').length
  const totalSeen = keywords.reduce((sum, keyword) => sum + keyword.totalSeen, 0)
  const newCount = keywords.reduce((sum, keyword) => sum + keyword.newCount, 0)
  const allVisibleSelected = visible.length > 0 && visible.every((keyword) => selected.has(keyword.id))

  const submitCreate = (event: FormEvent) => {
    event.preventDefault()
    const error = validateDraft(draft)
    if (error) {
      setNotice({ tone: 'error', text: error })
      return
    }
    create.mutate()
  }

  const toggleSelected = (id: number) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllVisible = () => {
    setSelected((current) => {
      const next = new Set(current)
      if (allVisibleSelected) visible.forEach((keyword) => next.delete(keyword.id))
      else visible.forEach((keyword) => next.add(keyword.id))
      return next
    })
  }

  return (
    <main className="m4-keywords mx-auto max-w-7xl px-4 pb-20 pt-8 sm:px-6 lg:px-8">
      <section className="relative overflow-hidden rounded-[2rem] border border-white/10 bg-slate-950 px-5 py-7 text-white shadow-2xl shadow-slate-950/20 sm:px-8 sm:py-9">
        <div className="m4-ambient m4-ambient-amber" />
        <div className="m4-ambient m4-ambient-indigo" />
        <div className="relative grid gap-8 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
          <div className="max-w-3xl">
            <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-amber-300/20 bg-amber-300/10 px-3 py-1.5 text-xs font-semibold tracking-[0.18em] text-amber-200 uppercase">
              <RadarIcon size={15} />
              M4 · 自动情报雷达
            </div>
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">让关键词在后台持续替你盯热点</h1>
            <p className="mt-3 max-w-2xl text-sm leading-7 text-slate-300 sm:text-base">
              设置抓取频率、数据源与通知偏好。系统只在发现新内容时提醒你，断线重连后也会补回错过的更新。
            </p>
          </div>

          <button
            type="button"
            onClick={() => setShowComposer((value) => !value)}
            aria-expanded={showComposer}
            className="m4-primary-button min-h-12 self-start px-5 lg:self-end"
          >
            {showComposer ? <XIcon size={18} /> : <PlusIcon size={18} />}
            {showComposer ? '收起添加面板' : '添加关键词'}
          </button>
        </div>

        <div className="relative mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Metric icon={<SignalIcon />} label="正在监控" value={enabledCount} suffix={`/ ${keywords.length}`} />
          <Metric icon={<LoaderIcon className={runningCount ? 'animate-spin' : ''} />} label="队列任务" value={runningCount} suffix=" 个" />
          <Metric icon={<DatabaseIcon />} label="累计见过" value={totalSeen} suffix=" 条" />
          <Metric icon={<PlusIcon />} label="最近新增" value={newCount} suffix=" 条" accent />
        </div>
      </section>

      <div className={`m4-disclosure-grid ${showComposer ? 'is-open' : ''}`}>
        <div className="overflow-hidden">
          <form onSubmit={submitCreate} className="m4-surface mt-5 p-5 sm:p-6">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <p className="m4-eyebrow">New watch</p>
                <h2 className="mt-1 text-xl font-semibold text-slate-950 dark:text-white">创建一个持续关注</h2>
              </div>
              <span className="rounded-full bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                启用后立即执行首轮
              </span>
            </div>

            <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(19rem,.75fr)]">
              <div className="space-y-4">
                <Field label="关键词" hint="全角、大小写与连续空格会自动归一去重。" required>
                  <div className="m4-input-wrap">
                    <SearchIcon size={18} />
                    <input
                      autoFocus
                      value={draft.text}
                      onChange={(event) => setDraft({ ...draft, text: event.target.value })}
                      placeholder="例如：Sora、端侧大模型、AI Agent"
                      className="m4-input"
                      maxLength={120}
                    />
                  </div>
                </Field>

                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="执行间隔" hint={`最短 ${MIN_INTERVAL} 分钟，降低上游封禁风险。`}>
                    <div className="m4-input-wrap">
                      <ClockIcon size={18} />
                      <input
                        type="number"
                        min={MIN_INTERVAL}
                        max={10_080}
                        value={draft.intervalMinutes}
                        onChange={(event) => setDraft({ ...draft, intervalMinutes: Number(event.target.value) })}
                        className="m4-input tabular-nums"
                      />
                      <span className="m4-input-suffix">分钟</span>
                    </div>
                  </Field>
                  <Field label="标签" hint="用逗号分隔，方便后续筛选。">
                    <div className="m4-input-wrap">
                      <TagIcon size={18} />
                      <input
                        value={draft.tagsText}
                        onChange={(event) => setDraft({ ...draft, tagsText: event.target.value })}
                        placeholder="产品，视频，重点"
                        className="m4-input"
                      />
                    </div>
                  </Field>
                </div>

                <Field label="备注" hint="可选，仅用于自己的管理。">
                  <textarea
                    value={draft.note}
                    onChange={(event) => setDraft({ ...draft, note: event.target.value })}
                    placeholder="为什么关注、希望重点观察什么……"
                    maxLength={500}
                    rows={3}
                    className="m4-textarea"
                  />
                </Field>
              </div>

              <div className="rounded-2xl border border-slate-200/80 bg-slate-50/80 p-4 dark:border-white/10 dark:bg-white/[0.03]">
                <ProviderPicker draft={draft} onChange={setDraft} />
                <div className="mt-5 grid gap-3">
                  <ToggleRow
                    checked={draft.notify}
                    onChange={(notify) => setDraft({ ...draft, notify })}
                    icon={draft.notify ? <BellIcon /> : <BellOffIcon />}
                    title="新增时通知"
                    description="无新增不打扰；断线期间的更新会在重连后补推。"
                  />
                  <ToggleRow
                    checked={draft.enabled}
                    onChange={(enabled) => setDraft({ ...draft, enabled })}
                    icon={draft.enabled ? <PlayIcon /> : <PauseIcon />}
                    title="立即启用"
                    description="停用只影响自动调度，随时仍可手动执行。"
                  />
                </div>
              </div>
            </div>

            <div className="mt-5 flex flex-col-reverse gap-3 border-t border-slate-200/80 pt-5 sm:flex-row sm:items-center sm:justify-between dark:border-white/10">
              <p className="text-xs leading-5 text-slate-500 dark:text-slate-400">
                重复关键词不会报错，系统会定位到已有配置。
              </p>
              <button
                type="submit"
                disabled={create.isPending || !draft.text.trim()}
                className="m4-primary-button min-h-12 px-6"
              >
                {create.isPending ? <LoaderIcon className="animate-spin" size={18} /> : <PlusIcon size={18} />}
                {create.isPending ? '正在创建…' : '开始关注'}
              </button>
            </div>
          </form>
        </div>
      </div>

      {notice && <NoticeBanner notice={notice} onClose={() => setNotice(null)} />}

      <section className="mt-6">
        <div className="mb-4 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="m4-eyebrow">Watchlist</p>
            <h2 className="mt-1 text-2xl font-semibold tracking-tight text-slate-950 dark:text-white">关注列表</h2>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">自动调度、增量结果与通知状态集中在这里。</p>
          </div>
          <label className="m4-input-wrap w-full lg:w-80">
            <span className="sr-only">筛选关键词</span>
            <SearchIcon size={18} />
            <input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="筛选关键词、标签或备注"
              className="m4-input"
            />
            {filter && (
              <button type="button" onClick={() => setFilter('')} className="m4-icon-button h-9 min-h-9 w-9 min-w-9" aria-label="清除筛选">
                <XIcon size={16} />
              </button>
            )}
          </label>
        </div>

        {selected.size > 0 && (
          <div className="m4-bulk-bar mb-4" role="region" aria-label="批量操作">
            <div className="flex items-center gap-3">
              <span className="grid size-8 place-items-center rounded-full bg-indigo-500 text-sm font-bold text-white">{selected.size}</span>
              <div>
                <p className="text-sm font-semibold text-slate-950 dark:text-white">已选择 {selected.size} 项</p>
                <button type="button" onClick={() => setSelected(new Set())} className="text-xs text-slate-500 hover:text-slate-950 dark:hover:text-white">
                  取消选择
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={batch.isPending} onClick={() => batch.mutate('enable')} className="m4-secondary-button">
                <PlayIcon size={16} />启用
              </button>
              <button type="button" disabled={batch.isPending} onClick={() => batch.mutate('disable')} className="m4-secondary-button">
                <PauseIcon size={16} />停用
              </button>
              <button
                type="button"
                disabled={batch.isPending}
                onClick={() => window.confirm(`将 ${selected.size} 个关键词移出列表？历史数据会保留。`) && batch.mutate('delete')}
                className="m4-danger-button"
              >
                <TrashIcon size={16} />移出列表
              </button>
            </div>
          </div>
        )}

        {isLoading ? (
          <KeywordSkeleton />
        ) : isError ? (
          <EmptyState
            icon={<AlertIcon />}
            title="关键词列表加载失败"
            detail="请检查服务端连接后刷新页面。"
          />
        ) : keywords.length === 0 ? (
          <EmptyState
            icon={<RadarIcon />}
            title="还没有关注的关键词"
            detail="添加第一个关键词，让热点雷达开始在后台工作。"
            action={<button type="button" className="m4-primary-button mt-5 px-5" onClick={() => setShowComposer(true)}><PlusIcon size={17} />添加关键词</button>}
          />
        ) : visible.length === 0 ? (
          <EmptyState icon={<SearchIcon />} title="没有匹配项" detail="换一个关键词、标签或备注试试。" />
        ) : (
          <div className="m4-surface overflow-hidden">
            <div className="hidden grid-cols-[3rem_minmax(15rem,1.4fr)_minmax(13rem,1fr)_minmax(13rem,1fr)_9rem] items-center border-b border-slate-200/80 bg-slate-50/70 px-4 py-3 text-xs font-semibold tracking-wide text-slate-500 uppercase lg:grid dark:border-white/10 dark:bg-white/[0.025] dark:text-slate-400">
              <label className="grid size-11 cursor-pointer place-items-center" title="选择当前可见项">
                <input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisible} className="m4-checkbox" />
              </label>
              <span>关键词</span>
              <span>调度</span>
              <span>数据与状态</span>
              <span className="text-right">操作</span>
            </div>

            <div className="divide-y divide-slate-200/80 dark:divide-white/10">
              {visible.map((keyword, index) => (
                <KeywordRow
                  key={keyword.id}
                  keyword={keyword}
                  index={index}
                  selected={selected.has(keyword.id)}
                  highlighted={highlight === keyword.id}
                  setRef={(node) => {
                    if (node) rowRefs.current.set(keyword.id, node)
                    else rowRefs.current.delete(keyword.id)
                  }}
                  onSelect={() => toggleSelected(keyword.id)}
                  onToggle={() => update.mutate({ id: keyword.id, patch: { enabled: !keyword.enabled } })}
                  onNotify={() => update.mutate({ id: keyword.id, patch: { notify: !keyword.notify } })}
                  onRun={() => runNow.mutate(keyword.id)}
                  onEdit={() => setEditing(keyword)}
                  onDelete={() => setDeleteRequest({ keyword, purge: false, confirmed: false })}
                  runPending={runNow.isPending && runNow.variables === keyword.id}
                  updatePending={update.isPending && update.variables?.id === keyword.id}
                />
              ))}
            </div>
          </div>
        )}
      </section>

      {editing && (
        <KeywordDialog
          keyword={editing}
          pending={update.isPending}
          onClose={() => setEditing(null)}
          onSave={(next) => {
            const error = validateDraft(next)
            if (error) {
              setNotice({ tone: 'error', text: error })
              return
            }
            update.mutate({ id: editing.id, patch: toPayload(next) })
          }}
        />
      )}

      {deleteRequest && (
        <DeleteDialog
          request={deleteRequest}
          pending={remove.isPending}
          onChange={setDeleteRequest}
          onClose={() => setDeleteRequest(null)}
          onConfirm={() => remove.mutate({ id: deleteRequest.keyword.id, purge: deleteRequest.purge })}
        />
      )}
    </main>
  )
}

function Metric({ icon, label, value, suffix, accent = false }: { icon: ReactNode; label: string; value: number; suffix: string; accent?: boolean }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.055] p-4 backdrop-blur-sm">
      <div className={`mb-3 grid size-9 place-items-center rounded-xl ${accent ? 'bg-amber-300 text-slate-950' : 'bg-white/10 text-slate-300'}`}>{icon}</div>
      <p className="text-xs font-medium tracking-wide text-slate-400">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums"><span>{value.toLocaleString('zh-CN')}</span><span className="ml-1 text-sm font-medium text-slate-400">{suffix}</span></p>
    </div>
  )
}

function Field({ label, hint, required = false, children }: { label: string; hint?: string; required?: boolean; children: ReactNode }) {
  return (
    <div className="block">
      <span className="mb-2 flex items-center gap-1 text-sm font-semibold text-slate-800 dark:text-slate-200">{label}{required && <span className="text-amber-600">*</span>}</span>
      {children}
      {hint && <span className="mt-1.5 block text-xs leading-5 text-slate-500 dark:text-slate-400">{hint}</span>}
    </div>
  )
}

function ProviderPicker({ draft, onChange }: { draft: KeywordDraft; onChange: (next: KeywordDraft) => void }) {
  const toggle = (provider: string) => {
    const next = new Set(draft.providers)
    if (next.has(provider)) next.delete(provider)
    else next.add(provider)
    onChange({ ...draft, allProviders: next.size === 0, providers: [...next] })
  }

  return (
    <fieldset>
      <legend className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-200"><SlidersIcon size={17} />数据源</legend>
      <p className="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">全部来源覆盖最广；也可以为高频关键词缩小范围。</p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => onChange({ ...draft, allProviders: true, providers: [] })}
          className={`m4-choice col-span-2 ${draft.allProviders ? 'is-active' : ''}`}
          aria-pressed={draft.allProviders}
        >
          <SignalIcon size={17} />全部数据源{draft.allProviders && <CheckIcon className="ml-auto" size={17} />}
        </button>
        {PROVIDERS.map((provider) => {
          const active = !draft.allProviders && draft.providers.includes(provider)
          return <button key={provider} type="button" onClick={() => toggle(provider)} className={`m4-choice ${active ? 'is-active' : ''}`} aria-pressed={active}>{SOURCE_LABEL[provider] ?? provider}{active && <CheckIcon className="ml-auto" size={16} />}</button>
        })}
      </div>
    </fieldset>
  )
}

function ToggleRow({ checked, onChange, icon, title, description }: { checked: boolean; onChange: (value: boolean) => void; icon: ReactNode; title: string; description: string }) {
  return (
    <button type="button" onClick={() => onChange(!checked)} className="flex min-h-16 w-full items-center gap-3 rounded-2xl border border-slate-200/80 bg-white p-3 text-left transition hover:border-slate-300 dark:border-white/10 dark:bg-slate-950/40 dark:hover:border-white/20" aria-pressed={checked}>
      <span className={`grid size-10 shrink-0 place-items-center rounded-xl ${checked ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-300' : 'bg-slate-100 text-slate-500 dark:bg-white/5 dark:text-slate-400'}`}>{icon}</span>
      <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-slate-900 dark:text-white">{title}</span><span className="mt-0.5 block text-xs leading-5 text-slate-500 dark:text-slate-400">{description}</span></span>
      <Switch checked={checked} />
    </button>
  )
}

function KeywordRow({ keyword, index, selected, highlighted, setRef, onSelect, onToggle, onNotify, onRun, onEdit, onDelete, runPending, updatePending }: {
  keyword: Keyword
  index: number
  selected: boolean
  highlighted: boolean
  setRef: (node: HTMLElement | null) => void
  onSelect: () => void
  onToggle: () => void
  onNotify: () => void
  onRun: () => void
  onEdit: () => void
  onDelete: () => void
  runPending: boolean
  updatePending: boolean
}) {
  const running = keyword.job?.status === 'pending' || keyword.job?.status === 'running'
  const failed = keyword.job?.status === 'failed'
  return (
    <article
      ref={setRef}
      className={`m4-keyword-row grid gap-4 px-4 py-5 lg:grid-cols-[3rem_minmax(15rem,1.4fr)_minmax(13rem,1fr)_minmax(13rem,1fr)_9rem] lg:items-center ${highlighted ? 'is-highlighted' : ''} ${!keyword.enabled ? 'is-disabled' : ''}`}
      style={{ '--m4-row-index': index } as CSSProperties}
    >
      <label className="absolute right-4 top-4 grid size-11 cursor-pointer place-items-center lg:static" title={`选择「${keyword.text}」`}>
        <input type="checkbox" checked={selected} onChange={onSelect} className="m4-checkbox" />
      </label>

      <div className="min-w-0 pr-12 lg:pr-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="break-words text-base font-semibold text-slate-950 dark:text-white">{keyword.text}</h3>
          <StatusPill keyword={keyword} />
          {keyword.newCount > 0 && <span className="rounded-full bg-emerald-500/10 px-2 py-1 text-xs font-bold text-emerald-700 dark:text-emerald-300">+{keyword.newCount} 新增</span>}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {(keyword.providers ?? PROVIDERS).map((provider) => <span key={provider} className="m4-chip">{SOURCE_LABEL[provider] ?? provider}</span>)}
          {keyword.tags.map((tag) => <span key={tag} className="m4-chip m4-chip-tag">#{tag}</span>)}
        </div>
        {keyword.note && <p className="mt-2 line-clamp-2 text-xs leading-5 text-slate-500 dark:text-slate-400">{keyword.note}</p>}
      </div>

      <div className="grid grid-cols-2 gap-3 rounded-2xl bg-slate-50/80 p-3 text-xs lg:block lg:bg-transparent lg:p-0 dark:bg-white/[0.025] lg:dark:bg-transparent">
        <div><span className="m4-mobile-label">频率</span><p className="flex items-center gap-2 font-medium text-slate-700 dark:text-slate-200"><ClockIcon size={15} />每 {formatInterval(keyword.intervalMinutes)}</p></div>
        <div className="lg:mt-2"><span className="m4-mobile-label">下次执行</span><p className="text-slate-500 dark:text-slate-400">{keyword.enabled ? relativeTime(keyword.nextRunAt) : '自动调度已暂停'}</p></div>
        <div className="col-span-2 lg:mt-2"><span className="m4-mobile-label">上次执行</span><p className="text-slate-500 dark:text-slate-400">{fmt(keyword.lastRunAt)}</p></div>
      </div>

      <div className="grid grid-cols-2 gap-3 rounded-2xl bg-slate-50/80 p-3 text-xs lg:block lg:bg-transparent lg:p-0 dark:bg-white/[0.025] lg:dark:bg-transparent">
        <div><span className="m4-mobile-label">内容库</span><p className="flex items-center gap-2 font-medium text-slate-700 dark:text-slate-200"><DatabaseIcon size={15} />{keyword.totalSeen.toLocaleString('zh-CN')} 条</p></div>
        <div><span className="m4-mobile-label">通知</span><button type="button" onClick={onNotify} disabled={updatePending} className="flex min-h-8 items-center gap-2 font-medium text-slate-700 hover:text-indigo-600 disabled:opacity-50 dark:text-slate-200 dark:hover:text-indigo-300">{keyword.notify ? <BellIcon size={15} /> : <BellOffIcon size={15} />}{keyword.notify ? '已开启' : '已关闭'}</button></div>
        {(running || failed) && <div className="col-span-2 mt-1"><JobProgress keyword={keyword} /></div>}
      </div>

      <div className="flex items-center justify-end gap-1 border-t border-slate-200/70 pt-3 lg:border-0 lg:pt-0 dark:border-white/10">
        <button type="button" onClick={onToggle} disabled={updatePending} className="m4-icon-button" aria-label={keyword.enabled ? `停用 ${keyword.text}` : `启用 ${keyword.text}`} title={keyword.enabled ? '停用自动调度' : '启用并立即执行'}>{updatePending ? <LoaderIcon className="animate-spin" size={17} /> : keyword.enabled ? <PauseIcon size={17} /> : <PlayIcon size={17} />}</button>
        <button type="button" onClick={onRun} disabled={running || runPending} className="m4-icon-button" aria-label={`立即执行 ${keyword.text}`} title={running ? '任务正在队列中' : '立即执行（停用时也可用）'}>{runPending || running ? <LoaderIcon className="animate-spin" size={17} /> : <RadarIcon size={17} />}</button>
        <button type="button" onClick={onEdit} className="m4-icon-button" aria-label={`编辑 ${keyword.text}`} title="编辑完整配置"><PencilIcon size={17} /></button>
        <button type="button" onClick={onDelete} className="m4-icon-button m4-icon-danger" aria-label={`删除 ${keyword.text}`} title="移出列表或永久删除"><TrashIcon size={17} /></button>
      </div>
    </article>
  )
}

function StatusPill({ keyword }: { keyword: Keyword }) {
  if (keyword.job?.status === 'running') return <span className="m4-status is-running"><LoaderIcon className="animate-spin" size={13} />执行中</span>
  if (keyword.job?.status === 'pending') return <span className="m4-status is-queued"><ClockIcon size={13} />排队中</span>
  if (keyword.job?.status === 'failed') return <span className="m4-status is-failed"><AlertIcon size={13} />上次失败</span>
  return keyword.enabled ? <span className="m4-status is-active"><span className="m4-live-dot" />监控中</span> : <span className="m4-status"><PauseIcon size={13} />已停用</span>
}

function JobProgress({ keyword }: { keyword: Keyword }) {
  const job = keyword.job
  if (!job) return null
  if (job.status === 'failed') return <div className="rounded-lg bg-rose-500/8 px-2.5 py-2 text-rose-700 dark:text-rose-300"><p className="font-semibold">任务失败 · 已尝试 {job.attempts}/{job.maxAttempts} 次</p>{job.lastError && <p className="mt-1 line-clamp-2 opacity-80">{job.lastError}</p>}</div>
  return <div className="rounded-lg bg-indigo-500/8 px-2.5 py-2 text-indigo-700 dark:text-indigo-300"><div className="flex items-center justify-between gap-2"><span className="font-semibold">{job.status === 'running' ? '正在抓取与分析' : '等待 Worker 领取'}</span><span className="tabular-nums">{job.attempts}/{job.maxAttempts}</span></div><div className="mt-2 h-1 overflow-hidden rounded-full bg-indigo-500/15"><span className={`block h-full rounded-full bg-indigo-500 ${job.status === 'running' ? 'm4-progress-running' : 'w-1/3'}`} /></div></div>
}

function KeywordDialog({ keyword, pending, onClose, onSave }: { keyword: Keyword; pending: boolean; onClose: () => void; onSave: (draft: KeywordDraft) => void }) {
  const [draft, setDraft] = useState(() => draftOf(keyword))
  const dialogRef = useDialogA11y(onClose)
  return (
    <div className="m4-modal-backdrop" role="presentation" onMouseDown={(event) => event.currentTarget === event.target && onClose()}>
      <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="edit-keyword-title" tabIndex={-1} className="m4-dialog max-w-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-200/80 px-5 py-4 dark:border-white/10">
          <div><p className="m4-eyebrow">Edit watch</p><h2 id="edit-keyword-title" className="mt-1 text-xl font-semibold text-slate-950 dark:text-white">编辑关键词配置</h2></div>
          <button type="button" onClick={onClose} className="m4-icon-button" aria-label="关闭"><XIcon size={18} /></button>
        </div>
        <div className="max-h-[72dvh] space-y-5 overflow-y-auto px-5 py-5">
          <Field label="关键词" required><div className="m4-input-wrap"><SearchIcon size={18} /><input autoFocus value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} className="m4-input" maxLength={120} /></div></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="执行间隔" hint={`最短 ${MIN_INTERVAL} 分钟。`}><div className="m4-input-wrap"><ClockIcon size={18} /><input type="number" min={MIN_INTERVAL} max={10_080} value={draft.intervalMinutes} onChange={(event) => setDraft({ ...draft, intervalMinutes: Number(event.target.value) })} className="m4-input" /><span className="m4-input-suffix">分钟</span></div></Field>
            <Field label="标签"><div className="m4-input-wrap"><TagIcon size={18} /><input value={draft.tagsText} onChange={(event) => setDraft({ ...draft, tagsText: event.target.value })} className="m4-input" placeholder="用逗号分隔" /></div></Field>
          </div>
          <ProviderPicker draft={draft} onChange={setDraft} />
          <Field label="备注"><textarea value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} maxLength={500} rows={3} className="m4-textarea" /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <ToggleRow checked={draft.notify} onChange={(notify) => setDraft({ ...draft, notify })} icon={draft.notify ? <BellIcon /> : <BellOffIcon />} title="新增通知" description="仅在有新增内容时发送。" />
            <ToggleRow checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} icon={draft.enabled ? <PlayIcon /> : <PauseIcon />} title="自动调度" description="重新启用后会立即执行一次。" />
          </div>
        </div>
        <div className="flex flex-col-reverse gap-2 border-t border-slate-200/80 px-5 py-4 sm:flex-row sm:justify-end dark:border-white/10"><button type="button" onClick={onClose} className="m4-secondary-button">取消</button><button type="button" disabled={pending} onClick={() => onSave(draft)} className="m4-primary-button px-5">{pending ? <LoaderIcon className="animate-spin" size={17} /> : <CheckIcon size={17} />}{pending ? '保存中…' : '保存配置'}</button></div>
      </section>
    </div>
  )
}

function DeleteDialog({ request, pending, onChange, onClose, onConfirm }: { request: DeleteRequest; pending: boolean; onChange: (request: DeleteRequest) => void; onClose: () => void; onConfirm: () => void }) {
  const dialogRef = useDialogA11y(onClose)
  const { keyword } = request
  const canDelete = !request.purge || request.confirmed
  return (
    <div className="m4-modal-backdrop" role="presentation" onMouseDown={(event) => event.currentTarget === event.target && onClose()}>
      <section ref={dialogRef} role="alertdialog" aria-modal="true" aria-labelledby="delete-keyword-title" aria-describedby="delete-keyword-description" tabIndex={-1} className="m4-dialog max-w-lg">
        <div className="px-5 pb-4 pt-6 text-center"><span className="mx-auto grid size-12 place-items-center rounded-2xl bg-rose-500/10 text-rose-600 dark:text-rose-300"><TrashIcon size={22} /></span><h2 id="delete-keyword-title" className="mt-4 text-xl font-semibold text-slate-950 dark:text-white">删除「{keyword.text}」？</h2><p id="delete-keyword-description" className="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">选择是否保留已经花费抓取与 AI 成本得到的历史数据。</p></div>
        <div className="space-y-2 px-5 pb-5">
          <label className={`m4-delete-choice ${!request.purge ? 'is-active' : ''}`}><input type="radio" name="delete-mode" checked={!request.purge} onChange={() => onChange({ ...request, purge: false, confirmed: false })} /><span><strong>仅移出关注列表</strong><small>{keyword.totalSeen} 条历史结果继续保留，可在站内搜索中命中。</small></span></label>
          <label className={`m4-delete-choice is-danger ${request.purge ? 'is-active' : ''}`}><input type="radio" name="delete-mode" checked={request.purge} onChange={() => onChange({ ...request, purge: true, confirmed: false })} /><span><strong>连同历史永久删除</strong><small>关键词、执行记录与历史结果都会被清除，无法恢复。</small></span></label>
          {request.purge && <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-xl bg-rose-500/8 p-3 text-sm text-rose-800 dark:text-rose-200"><input type="checkbox" checked={request.confirmed} onChange={(event) => onChange({ ...request, confirmed: event.target.checked })} className="m4-checkbox mt-0.5" /><span>我理解这会永久删除 {keyword.totalSeen} 条已积累的数据。</span></label>}
        </div>
        <div className="flex flex-col-reverse gap-2 border-t border-slate-200/80 px-5 py-4 sm:flex-row sm:justify-end dark:border-white/10"><button autoFocus type="button" onClick={onClose} className="m4-secondary-button">取消</button><button type="button" disabled={pending || !canDelete} onClick={onConfirm} className={request.purge ? 'm4-danger-button' : 'm4-primary-button px-5'}>{pending ? <LoaderIcon className="animate-spin" size={17} /> : <TrashIcon size={17} />}{pending ? '正在删除…' : request.purge ? '永久删除' : '移出列表'}</button></div>
      </section>
    </div>
  )
}

function NoticeBanner({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  const Icon = notice.tone === 'error' ? AlertIcon : notice.tone === 'success' ? CheckIcon : SignalIcon
  return <div className={`m4-notice is-${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'} aria-live="polite"><Icon size={18} /><span className="flex-1">{notice.text}</span><button type="button" onClick={onClose} className="m4-icon-button h-9 min-h-9 w-9 min-w-9" aria-label="关闭提示"><XIcon size={15} /></button></div>
}

function EmptyState({ icon, title, detail, action }: { icon: ReactNode; title: string; detail: string; action?: ReactNode }) {
  return <div className="m4-surface grid min-h-72 place-items-center px-5 py-12 text-center"><div><span className="mx-auto grid size-14 place-items-center rounded-2xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-300">{icon}</span><h3 className="mt-4 text-lg font-semibold text-slate-950 dark:text-white">{title}</h3><p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-500 dark:text-slate-400">{detail}</p>{action}</div></div>
}

function KeywordSkeleton() {
  return <div className="m4-surface divide-y divide-slate-200/80 overflow-hidden dark:divide-white/10">{[0, 1, 2].map((item) => <div key={item} className="flex gap-4 px-5 py-6"><span className="m4-skeleton size-11 rounded-xl" /><div className="flex-1 space-y-3"><span className="m4-skeleton block h-5 w-44 rounded" /><span className="m4-skeleton block h-3 w-72 max-w-full rounded" /><span className="m4-skeleton block h-3 w-56 max-w-full rounded" /></div></div>)}</div>
}

function Switch({ checked }: { checked: boolean }) {
  return <span className={`m4-switch ${checked ? 'is-on' : ''}`} aria-hidden="true"><span /></span>
}

function useDialogA11y(onClose: () => void) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const dialogRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = [...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )].filter((element) => !element.hidden && element.getClientRects().length > 0)
      if (!focusable.length) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]!
      const last = focusable.at(-1)!
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', handler)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', handler)
      document.body.style.overflow = overflow
      previousFocus?.focus()
    }
  }, [])
  return dialogRef
}

function toPayload(draft: KeywordDraft): Partial<Keyword> & { text: string } {
  return {
    text: draft.text.trim(),
    intervalMinutes: draft.intervalMinutes,
    enabled: draft.enabled,
    providers: draft.allProviders || draft.providers.length === 0 ? null : draft.providers,
    notify: draft.notify,
    note: draft.note.trim() || null,
    tags: parseTags(draft.tagsText),
  }
}

function validateDraft(draft: KeywordDraft): string | null {
  if (!draft.text.trim()) return '请输入要关注的关键词。'
  if (!Number.isInteger(draft.intervalMinutes) || draft.intervalMinutes < MIN_INTERVAL) return `执行间隔不能短于 ${MIN_INTERVAL} 分钟。`
  if (draft.note.length > 500) return '备注不能超过 500 个字符。'
  return null
}

function parseTags(value: string): string[] {
  return [...new Set(value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))]
}

function fmt(timestamp: number | null): string {
  if (!timestamp) return '尚未执行'
  return new Date(timestamp).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function relativeTime(timestamp: number | null): string {
  if (!timestamp) return '等待调度'
  const diff = timestamp - Date.now()
  if (diff <= 1_000) return '即将执行'
  const minutes = Math.ceil(diff / 60_000)
  if (minutes < 60) return `${minutes} 分钟后`
  const hours = Math.ceil(minutes / 60)
  if (hours < 24) return `${hours} 小时后`
  return `${Math.ceil(hours / 24)} 天后`
}

function formatInterval(minutes: number): string {
  if (minutes % 1_440 === 0) return `${minutes / 1_440} 天`
  if (minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}
