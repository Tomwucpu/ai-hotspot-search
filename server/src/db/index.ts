import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../config.js'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * 用 Node 内置 node:sqlite（需 Node 22.5+），不用 better-sqlite3。
 * 理由：better-sqlite3 是原生模块，Node 24 无预编译包时要走 node-gyp，
 * 且 npm 11 默认拦截安装脚本，部署环境很容易装不上。内置模块零编译。
 */
export const rawDb = new DatabaseSync(config.dbPath)

rawDb.exec('PRAGMA journal_mode = WAL')
rawDb.exec('PRAGMA synchronous = NORMAL')
rawDb.exec('PRAGMA foreign_keys = ON')
rawDb.exec('PRAGMA busy_timeout = 5000')

export type Row = Record<string, unknown>
type Param = string | number | null | bigint | Uint8Array

/**
 * node:sqlite 不接受 boolean/undefined 绑定，会直接抛
 * "Provided value cannot be bound to SQLite parameter"。
 * 所有入参统一过这里，把 boolean → 0/1、undefined → null。
 */
function coerce(v: unknown): Param {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v)
  return v as Param
}

export interface Stmt<T = Row> {
  get(...params: unknown[]): T | undefined
  all(...params: unknown[]): T[]
  run(...params: unknown[]): { changes: number; lastInsertRowid: number }
}

const cache = new Map<string, ReturnType<DatabaseSync['prepare']>>()

/** 预处理语句带缓存 —— 热路径（结果写入、调度扫描）会反复用同一条 SQL。 */
export function sql<T = Row>(query: string): Stmt<T> {
  let stmt = cache.get(query)
  if (!stmt) {
    stmt = rawDb.prepare(query)
    cache.set(query, stmt)
  }
  const s = stmt
  return {
    get: (...p) => s.get(...p.map(coerce)) as T | undefined,
    all: (...p) => s.all(...p.map(coerce)) as T[],
    run: (...p) => {
      const r = s.run(...p.map(coerce))
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }
    },
  }
}

/**
 * 事务包装。node:sqlite 没有 better-sqlite3 的 db.transaction()，手写。
 *
 * 必须可重入：service 层会互相调用（如 batch 里循环调 update），
 * 嵌套 BEGIN 会直接报 "cannot start a transaction within a transaction"。
 * 外层用 BEGIN，内层降级为 SAVEPOINT，语义仍然正确。
 */
let txDepth = 0

export function tx<T>(fn: () => T): T {
  const depth = txDepth++
  const savepoint = `sp_${depth}`
  rawDb.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${savepoint}`)
  try {
    const out = fn()
    rawDb.exec(depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`)
    return out
  } catch (e) {
    try {
      rawDb.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}`)
      if (depth > 0) rawDb.exec(`RELEASE ${savepoint}`)
    } catch {
      /* 回滚失败时保留原始异常 */
    }
    throw e
  } finally {
    txDepth = depth
  }
}

/**
 * 幂等加列。
 *
 * 这个项目没有版本化 migration，靠每次启动跑一遍 schema.sql（全部 IF NOT EXISTS）。
 * 但 `CREATE TABLE IF NOT EXISTS` 对**已存在**的表是彻底的空操作 —— 表里少的列不会补上。
 * 所以给老库加列必须单独走这里：先查 PRAGMA table_info，缺了才 ALTER。
 * 表本身还不存在（全新库）时直接跳过，随后的 CREATE TABLE 会带上这些列。
 */
function ensureColumn(table: string, column: string, ddl: string): void {
  const cols = rawDb.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.length === 0 || cols.some((c) => c.name === column)) return
  rawDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  console.log(`[db] 补列 ${table}.${column}`)
}

export function ensureSchema(): void {
  /**
   * 加列必须跑在 schema.sql **之前**：schema.sql 里的索引会引用新列
   * （如 ix_runs_norm 用到 search_runs.keyword_norm），在老库上先建索引会
   * 直接报 "no such column"。M1 → M2 的加列，各自幂等，顺序无关。
   */
  ensureColumn('search_runs', 'keyword_norm', 'TEXT')
  ensureColumn('summaries', 'related_queries', 'TEXT')
  ensureColumn('llm_usage', 'cache_write_tokens', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn('llm_usage', 'cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn('ai_batch_items', 'row_ids', 'TEXT')

  // schema.sql 全部 DDL 都是 IF NOT EXISTS，每次启动执行即可
  rawDb.exec(readFileSync(resolve(here, 'schema.sql'), 'utf8'))
}

export const now = (): number => Date.now()
