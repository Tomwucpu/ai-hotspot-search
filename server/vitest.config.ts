import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    /**
     * node:sqlite 在测试期要绕一下。
     *
     * Vite 判断内置模块用的是 `builtinModules` 清单，而 node:sqlite 不在里面
     * （它只能带 node: 前缀 import），于是 Vite 把前缀剥掉、当成一个叫 sqlite 的
     * npm 包去解析，报 "Failed to load url sqlite"。垫片用 createRequire 把这次
     * import 推迟到运行时，Vite 就不会去解析它。生产代码不受影响，照常 import node:sqlite。
     */
    alias: {
      'node:sqlite': fileURLToPath(new URL('./test/shims/node-sqlite.ts', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    // 注入 DB_PATH 与 AI_ENABLED，必须先于测试文件的 import 执行
    setupFiles: ['./test/setup.ts'],
  },
})
