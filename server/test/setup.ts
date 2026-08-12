import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 测试环境变量。**只设 env，不 import src** ——
 * setup 文件里 import 到 node:sqlite 会让 Vite 把它当成一个叫 "sqlite" 的 npm 包去解析并报错，
 * 建表因此放在测试文件里（那边的 import 走的是正常的 SSR 外置路径）。
 *
 * DB_PATH 必须在这里设：db/index.ts 是模块加载时就打开连接的，晚一步就会写到开发库上。
 */
const path = join(tmpdir(), `ai-hotspot-test-${process.pid}.sqlite`)
for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true })
process.env.DB_PATH = path

// AI 一律关掉：单测不该发出任何网络请求，也不该依赖有没有凭据
process.env.AI_ENABLED = 'false'
