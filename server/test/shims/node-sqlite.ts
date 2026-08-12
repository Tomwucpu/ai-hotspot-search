/**
 * node:sqlite 的测试期垫片。
 *
 * Vite 判断内置模块用的是 builtinModules 清单，而 node:sqlite 不在里面
 * （它只能带 node: 前缀 import），于是 Vite 会把前缀剥掉、当成一个叫 sqlite 的
 * npm 包去找，然后报 "Failed to load url sqlite"。
 * 走 createRequire 让这个 import 在运行时才发生，Vite 就不会去解析它。
 * 只在 vitest.config.ts 的 alias 里生效，生产代码照常 import node:sqlite。
 */
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)
export const { DatabaseSync, StatementSync, constants } = nodeRequire('node:sqlite')
