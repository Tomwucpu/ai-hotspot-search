import type { SearchProvider } from './types.js'
import { hackernews } from './hackernews.js'
import { juejin } from './juejin.js'
import { bing } from './bing.js'
import { arxiv } from './arxiv.js'
import { bilibili } from './bilibili.js'
import { kr36 } from './kr36.js'
import { weibo } from './weibo.js'

export const providers: SearchProvider[] = [hackernews, juejin, bing, arxiv, bilibili, kr36, weibo]

export const searchableProviders = providers.filter((p) => (p.capabilities ?? ['search']).includes('search'))
export const trendingProviders = providers.filter((p) => p.capabilities?.includes('trending'))

export const providerMap = new Map(providers.map((p) => [p.id, p]))

export function resolveProviders(ids?: string[] | null): SearchProvider[] {
  if (!ids || ids.length === 0) return searchableProviders
  return ids
    .map((id) => providerMap.get(id))
    .filter((p): p is SearchProvider => !!p && (p.capabilities ?? ['search']).includes('search'))
}

export * from './types.js'
export { hackernews, juejin, bing, arxiv, bilibili, kr36, weibo }
