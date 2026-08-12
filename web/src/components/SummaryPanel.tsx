import type { Summary } from '../types'

/**
 * AI 摘要面板。
 *
 * 摘要要十几秒才写完，所以 overview 是**逐字**到达的：streaming 期间
 * 直接把已到达的文本渲染出来并带一个光标，写完后 themes/timeline 一次性补上。
 * 干等一片空白和逐字出现，是两个产品。
 */
export function SummaryPanel({
  overview,
  summary,
  streaming,
  reused,
  onQuery,
}: {
  overview: string
  summary: Summary | null
  streaming: boolean
  reused: boolean
  onQuery: (q: string) => void
}) {
  const text = summary?.overview || overview
  // 一个字都还没到就先不占位 —— 降级时摘要根本不会来，
  // 提前渲染一个写着「生成中…」的空框子，等于承诺一个不会兑现的东西
  if (!text && !summary) return null

  return (
    <section className="mt-5 rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/40">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-semibold text-slate-700 dark:text-slate-300">AI 摘要</h2>
        {streaming && <span className="text-xs text-slate-400">生成中…</span>}
        {reused && (
          <span
            className="rounded bg-slate-200 px-1.5 py-0.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-400"
            title="近期同关键词已生成过摘要，直接复用，不重复调用模型"
          >
            复用
          </span>
        )}
      </div>

      <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-800 dark:text-slate-200">
        {text}
        {streaming && <span className="ml-0.5 inline-block animate-pulse">▌</span>}
      </p>

      {summary && summary.themes.length > 0 && (
        <ul className="mt-3 space-y-2">
          {summary.themes.map((t) => (
            <li key={t.title} className="text-sm">
              <span className="font-medium text-slate-800 dark:text-slate-200">{t.title}</span>
              {/* refs 指向结果列表里的序号，让「这个说法从哪来」可追溯 */}
              {t.refs.length > 0 && (
                <span className="ml-1.5 text-xs text-slate-400">
                  #{t.refs.map((r) => r + 1).join(' #')}
                </span>
              )}
              <p className="text-slate-600 dark:text-slate-400">{t.detail}</p>
            </li>
          ))}
        </ul>
      )}

      {summary && summary.timeline.length > 0 && (
        <ol className="mt-3 space-y-1 border-l border-slate-200 pl-3 dark:border-slate-700">
          {summary.timeline.map((e, i) => (
            <li key={`${e.date}-${i}`} className="text-sm text-slate-600 dark:text-slate-400">
              <span className="mr-2 tabular-nums text-slate-400">{e.date}</span>
              {e.event}
            </li>
          ))}
        </ol>
      )}

      {summary && summary.relatedQueries.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-slate-400">继续查：</span>
          {summary.relatedQueries.map((q) => (
            <button
              key={q}
              onClick={() => onQuery(q)}
              className="rounded-full border border-slate-300 px-2.5 py-0.5 text-xs text-slate-600 hover:border-slate-500 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:text-slate-100"
            >
              {q}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
