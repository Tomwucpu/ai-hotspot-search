import type { SearchProvider } from './types.js'
import { hackernews } from './hackernews.js'
import { juejin } from './juejin.js'
import { bing } from './bing.js'
import { arxiv } from './arxiv.js'

export const providers: SearchProvider[] = [hackernews, juejin, bing, arxiv]

export const providerMap = new Map(providers.map((p) => [p.id, p]))

export function resolveProviders(ids?: string[] | null): SearchProvider[] {
  if (!ids || ids.length === 0) return providers
  return ids.map((id) => providerMap.get(id)).filter((p): p is SearchProvider => !!p)
}

export * from './types.js'
export { hackernews, juejin, bing, arxiv }
