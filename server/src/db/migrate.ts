import { ensureSchema, sql } from './index.js'

ensureSchema()

const tables = sql<{ name: string }>(
  `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
).all()
const indexes = sql<{ n: number }>(
  `SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'`,
).get()

console.log(`schema ready — ${tables.length} tables, ${indexes?.n ?? 0} indexes`)
for (const t of tables) console.log('  ' + t.name)
