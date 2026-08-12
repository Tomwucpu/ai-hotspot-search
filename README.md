# AI 热点查询

关键词驱动的多源热点聚合平台。输入关键词 → 并发抓取多个信息源 → 归一化去重 → 排序展示；也可以把关键词加入关注列表，定时抓取、只在**有新内容时**推送。

当前进度：**M1 已完成**（详见 [PLAN.md](./PLAN.md)）。AI 分析服务是 M2，尚未接入。

## 环境要求

- **Node ≥ 22.5**（用了内置的 `node:sqlite`，无原生模块、无需编译）
- 无需 API key —— M1 的四个数据源全部免费

## 启动

```bash
npm install
npm run migrate       # 建表（幂等，可重复执行）
npm run dev           # 后端 :8787 + 前端 :5173
```

打开 http://localhost:5173

单独启动：`npm run dev:server` / `npm run dev:web`

## 数据源

| 源 | 方式 | 语种 | 权威度 | 备注 |
|---|---|---|---|---|
| HackerNews | Algolia API | en | 0.7 | 稳定，~1s |
| 掘金 | 搜索 API | zh | 0.5 | 需 gzip 解压 |
| Bing | `format=rss` 端点 | 双语 | 0.4 | 固定 10 条、不支持算子、必须带 `mkt` |
| arXiv | Atom API | en | 0.9 | 一手论文，慢（15–30s） |

**Bing 走的是 RSS 而不是爬 HTML** —— 直接请求搜索页 HTML 会返回人机验证页。RSS 端点稳定返回且不触发验证，代价是固定 10 条、翻页和 `site:` 等算子全部失效。详见 `server/src/providers/bing.ts` 的注释。

## 测试

```bash
npm test                              # 28 个单测（解析器快照 + 管道逻辑）
npx tsx test/ws-smoke.ts Sora         # WS 分阶段推送冒烟（需先起服务端）
npx tsx test/integration.ts           # 关键词五个决策 + 增量判定验收（需空库）
```

解析器快照测试用的是**真实响应 fixture**（`server/test/fixtures/`），专门守「上游改结构时解析器不报错、只安静返回空数组」这个失败模式。每个用例都断言条数 > 0。

## 结构

```
server/src/
  config.ts            所有阈值与权重集中在这里
  db/                  schema.sql + node:sqlite 薄封装（可重入事务、boolean 转换）
  http/                HttpClient（UA池/退避/解压/重定向）、令牌桶、熔断器
  providers/           四个源，解析逻辑与网络请求分离以便单测
  pipeline/            rank.ts 去重与打分、search.ts fan-out 编排
  jobs/                SQLite 任务队列 + worker + 调度器
  services/keywords.ts 关键词五个决策的实现
  routes/              Hono + Zod 路由
  ws/hub.ts            WS 连接管理与广播
web/src/
  pages/SearchPage     WS 流式接收、多维排序、来源筛选
  pages/KeywordsPage   关键词表格、行内编辑、批量操作
```

## 几个刻意的设计选择

**删除默认软删。** 历史结果是花抓取配额换来的，硬删会一起丢。`DELETE /api/keywords/:id` 只是移出列表，历史仍可站内检索；`?purge=true` 才连历史一并清除，前端做二次确认。

**关键词改名要留快照。** `search_runs.keyword_text` 存执行当时的文本，否则把「Sora」改成「Sora 2」后，回看三个月前的记录会显示成新名字。

**停用只停自动调度。** 停用后不再定时抓取、不再推送，但历史保留、站内可搜、**手动触发仍然允许**。

**改间隔立即重算 `next_run_at`。** 否则会出现「间隔从 6 小时改成 30 分钟，却还要等 6 小时才生效」。重新启用时直接设为当前时间，立刻跑一次。

**定时抓取只推新增。** `keyword_seen` 按 url_hash 记账，无新增则完全不推送 —— 每 30 分钟重推全量会直接把人逼到关掉这个功能。

**游标分页而非 offset。** M2 的 AI 评分会异步改写 `score`，offset 分页在翻页过程中会重复或跳过条目。

**可信度是启发式参考，不是事实核查。** LLM 无法验证事实真伪。这里用四个信号做分级，最强的一个是客观的：`dedup_group` 内的独立来源数。UI 必须展示依据，低可信度**不隐藏内容**。

## 已知限制

- Bing 每次查询固定 10 条，且不支持 `site:`、引号等算子
- X/Twitter 暂无可用免费路径（原定的 `site:x.com` 方案因上一条作废）
- 中文关键词在 HN/arXiv 上零命中，英文词在掘金上同理 —— 需要 M2 的 Query Expansion 做跨语种扩展
- 相关性目前是规则打分（标题/摘要命中），AI 评分在 M2
