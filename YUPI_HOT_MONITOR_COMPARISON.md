# 当前项目与 `liyupi/yupi-hot-monitor` 的差异及改进建议

## 结论先行

两个项目属于同一类产品：**关键词监控 → 多源采集 → AI 分析 → 列表筛选/排序 → 实时通知**。

当前目录中的项目并不是目标项目的“简化版”。截至当前代码状态，它在以下方面反而更完整：

- 多源采集的统一 Provider 抽象，以及缓存、限流、熔断、超时和过期缓存降级；
- 可恢复的 SQLite 任务队列，而不是只有一个裸 `cron`；
- 批量 AI 评估、成本预算、调用记账、结果复用和定时任务 Batches 通道；
- URL/标题相似度去重、跨源印证、源内热度归一化、可信度依据；
- SQLite FTS5 站内搜索、游标分页、软删除、关键词快照和 WebSocket 断线补偿；
- Docker 部署、源健康页和较完整的自动化测试。

如果目标是“做出与鱼皮项目相近的产品体验”，最需要补的不是重写采集管道，而是**产品闭环能力**：

1. 持久化通知中心与邮件通知；
2. 仪表盘统计和全局“立即扫描”；
3. Twitter/X、搜狗（或同等社交/中文网页源）等目标项目的特色数据源；
4. 每条结果的关键词命中和“真实性风险”展示；
5. Agent Skills 技能包；
6. 设置页和通知配置。

建议保留当前项目的可靠性和成本护栏，不要直接复制目标项目的逐条 LLM 调用、裸 `node-cron`、offset 分页和硬删除设计。

## 1. 对比口径

### 当前项目

- 本地目录：`ai-hotspot-search`；
- 代码基线：当前仓库提交 `12098b0`（M5），但工作区存在用户未提交修改；本文按当前文件内容分析，不覆盖这些修改；
- 本地说明：[README.md](./README.md)、[PLAN.md](./PLAN.md)；
- 当前项目的构建和测试已实际执行：`npm run build` 通过，Vitest **112 个测试全部通过**。

### 目标项目

- 仓库：[liyupi/yupi-hot-monitor](https://github.com/liyupi/yupi-hot-monitor)；
- 本文对照的是 `master` 快照 `cd48b0885bfa8ae9c8043cf78ef6cfd045530bdb`，以仓库 README 和源码为准；
- 目标仓库 README 的“8+ 数据源”是产品宣传口径，实际默认定时检查代码需要结合 `server/src/jobs/hotspotChecker.ts` 阅读，不能只按 README 统计；
- 目标项目 README 写的是 OpenRouter key 必需，但源码在没有 key 时会走 fallback，因此“必需”更接近推荐配置，而不是硬性启动条件。

## 2. 核心能力对照表

| 能力 | `yupi-hot-monitor` 的实际形态 | 当前项目的实际形态 | 判断 |
|---|---|---|---|
| 关键词管理 | Prisma + SQLite；添加、编辑、删除、激活/暂停；有 `category` | SQLite；关键词规范化去重、软删除、批量启停/删除、备注、标签、源选择、可配置间隔 | 当前更强，交互模型不同 |
| 定时监控 | 全局 `node-cron`，每 30 分钟扫描所有激活关键词 | 每分钟扫描到期关键词；每个关键词可配置间隔，最短 30 分钟；SQLite 队列、重试、崩溃恢复、任务去重 | 当前明显更强 |
| 手动扫描 | `POST /api/check-hotspots`，一次检查所有激活关键词 | `POST /api/keywords/:id/run`，按关键词入队手动执行 | 当前缺少“全局一键扫描”入口 |
| 国际数据源 | Twitter/X（需 `TWITTER_API_KEY`）、Bing HTML、Hacker News；Google/DDG 函数存在但不在默认定时数组中 | Hacker News、Bing RSS、arXiv；另有中文/技术源 | 覆盖方向不同，当前缺 Twitter |
| 中文数据源 | 搜狗、B 站、微博热搜；B 站还会检测账号并抓账号视频 | 掘金、B 站、36 氪；微博独立作为 trending 源，不伪装成关键词搜索 | 当前缺搜狗/账号检测，但有 arXiv/36 氪/掘金 |
| Query Expansion | OpenRouter 扩展词；结果仅进程内缓存；默认采集仍主要按原关键词搜索，扩展词用于预匹配 | 扩展结果持久化 7 天；按源语种分派，每个源实际使用一个扩展词 | 当前的扩展更真正参与检索 |
| AI 相关性 | 每条内容独立判断 `relevance`、`relevanceReason`、`importance`、`summary` | 去重后 top 30 一次批量评估相关性、重要性、可信度、依据、标签；另有全局流式摘要 | 当前成本和一致性更好；目标的单条摘要字段更直观 |
| AI 真假/命中 | `isReal`、`keywordMentioned`，并按阈值过滤 | 不做二元事实判断；提供可信度参考、交叉来源数和依据 | 语义不同，当前更谨慎但缺目标项目的筛选字段 |
| 实时推送 | Socket.IO 事件：`hotspot:new`、`notification` | 原生 WebSocket；分阶段搜索事件、关键词增量事件、心跳、指数退避、断线补偿 | 当前协议和可靠性更强；目标通知体验更完整 |
| 邮件通知 | Nodemailer；高/紧急热点发 SMTP 邮件 | 暂无邮件渠道 | 明确缺口 |
| 通知中心 | Notification 表、未读数、单条/全部已读、删除、清空 | `keyword_updates` 只用于增量事件落库和断线补偿；前端主要是临时 Toast | 明确缺口 |
| 历史搜索 | 普通 offset 分页；热点列表查询 | FTS5 trigram 站内搜索、游标分页、跨 run 去重、历史 run/摘要回看 | 当前更强 |
| 筛选/排序 | 来源、重要性、关键词、时间、`isReal`；发布时间/相关性/热度/重要性排序 | 来源、重要性、可信度、标签、语言、时间、新增标记；综合分/时间/热度/相关性/重要性/可信度排序 | 当前维度更多，但缺 `isReal` 兼容项 |
| 仪表盘 | 总热点、今日新增、紧急热点、监控词、实时热点流、通知抽屉 | 搜索页、关键词页、源状态页、趋势区、AI 用量角标；没有同等的总览仪表盘 | 明确缺口 |
| 设置 | `/api/settings` 键值设置 API | 主要通过 `server/.env` 配置；没有运行时设置页 | 明确缺口 |
| Agent Skills | `skills/hot-monitor`，含 `SKILL.md`、中文/英文/Twitter 搜索脚本、Markdown 报告脚本 | 暂无技能包或 CLI 报告入口 | 明确缺口 |
| 部署 | README 以两个终端本地启动为主，Prisma SQLite | Docker Compose 单容器托管 API、WS、前端，SQLite 命名卷，健康检查 | 当前更适合长期运行 |
| 测试与上游保护 | 有排序/AI 单测，但抓取保护较简单，失败多返回空数组 | 解析器 fixture、管道/路由/WS/AI/M4/M5 测试；熔断、限流、缓存、静默空结果告警 | 当前明显更强 |

## 2.1 技术栈和工程形态差异

| 层级 | `yupi-hot-monitor` | 当前项目 |
|---|---|---|
| 后端框架 | Express 5 | Hono + `@hono/node-server` |
| 实时通信 | Socket.IO（带 polling fallback） | 原生 WebSocket + `@hono/node-ws`，自定义心跳/重连/补偿协议 |
| 数据访问 | Prisma Client + Prisma migrations | Node 22+ 内置 `node:sqlite` + 幂等 schema/补列逻辑 |
| 抓取实现 | Axios + Cheerio，主要是网页 HTML/第三方接口 | 统一 Provider 接口 + 自定义 HttpClient；API、RSS、XML、受限接口分开处理 |
| 调度 | `node-cron` 每 30 分钟执行一轮 | SQLite jobs 队列 + scheduler + worker；可重试、去重、恢复僵死任务 |
| AI 接入 | OpenRouter SDK，偏逐条分析 | OpenAI 兼容接口，扩展/批量评估/流式摘要分阶段，支持预算与 Batches 降级 |
| 前端 | React 19 + Tailwind + Framer Motion + Lucide，单一仪表盘 | React 18 + Vite + Tailwind + TanStack Query，搜索/关键词/源状态三页 |
| 部署 | README 主要描述前后端两个终端启动 | Docker Compose 单容器托管前端、API、WS，SQLite 使用命名卷 |

这意味着两者的差异既是功能差异，也是工程取舍差异：目标项目更强调教学项目的可见功能和视觉效果；当前项目更强调单人长期运行时的故障隔离、成本和数据一致性。

## 3. 目标项目实际做了什么

### 3.1 默认定时采集链路

目标项目的 `server/src/jobs/hotspotChecker.ts` 大致是：

1. 查询所有 `isActive` 的关键词；
2. 尝试检测 B 站账号并抓取账号最新视频；
3. 调用 Query Expansion；
4. 并行请求 Twitter、Bing、Hacker News、搜狗、B 站、微博；
5. URL 去重、7 天新鲜度过滤、按来源优先级排序；
6. 按 Twitter 15 条、其它来源 10 条的配额逐条处理；
7. 每条内容调用 AI，过滤 `isReal=false`、低相关性和未命中关键词的内容；
8. 写入热点、创建通知、发 Socket.IO 事件；高/紧急内容再发邮件。

需要特别注意：

- `searchGoogle`、`searchDuckDuckGo` 在源码中存在，但默认 `runHotspotCheck` 的 source 数组并没有调用它们；
- 目标仓库的技能包脚本支持更多来源，但技能包是“无服务器、脚本式”路径，不等于 Web 服务默认采集链路；
- 目标项目的 `isReal` 是 LLM 判断，不是事实核查服务，不能当作客观真假证明。

### 3.2 前端产品形态

目标项目把能力集中在一个仪表盘：

- “热点雷达”总览：总量、今日新增、紧急热点、监控词数量；
- 实时热点流；
- 来源、重要性、关键词、时间、真实性筛选；
- 通知铃铛、未读数、全部已读；
- “立即扫描”按钮；
- 赛博朋克/霓虹视觉、动效和卡片化信息密度。

当前项目的 SearchPage 已经具备更复杂的搜索体验，但入口是“搜索优先”，而不是“监控雷达优先”。这会让两者在用户第一眼感受上差别较大，即使后端能力已经接近甚至超过目标项目。

## 4. 当前项目已经具备的等价能力

以下能力不需要重新开发，只需在产品层补齐入口或调整文案：

- **关键词监控**：`keywords` 表、启停、间隔、数据源选择、手动运行、任务状态；
- **多源并发采集**：`server/src/providers/` + `server/src/pipeline/search.ts`；
- **查询扩展**：`server/src/ai/expand.ts`，并按中英文源分派；
- **AI 相关性和重要性**：`server/src/ai/evaluate.ts`；
- **AI 摘要**：`server/src/ai/summarize.ts`，支持流式 overview、主题、时间线和相关查询；
- **实时更新**：`server/src/ws/hub.ts`、`web/src/hooks/useWebSocket.ts`；
- **多维筛选排序**：`/api/results` 与 SearchPage；
- **历史热点检索**：FTS5 + `/api/search?mode=local`；
- **新增内容通知**：`keyword_seen`、`keyword_updates`、Toast 和断线补偿；
- **AI 降级**：无 key、关闭 AI、预算耗尽和调用失败都能继续展示规则排序结果；
- **生产运行**：Docker、持久化 SQLite、健康检查；
- **运行维护**：ProvidersPage 展示熔断、空结果、最近成功、错误和配额。

因此，若只要求“能添加关键词、定时抓取、AI 分析、实时看到新热点”，当前项目已经达到目标项目的核心功能范围。

## 5. 主要差异与缺口

### 5.1 产品闭环缺口（优先补）

#### A. 没有邮件通知和可管理的通知中心

当前项目有持久化的 `keyword_updates`，解决的是 WebSocket 断线补偿，不等同于目标项目的 Notification 产品能力：

- 没有通知列表页或未读数；
- 没有单条已读、全部已读、删除、清空；
- 没有 SMTP 配置和邮件发送；
- 没有通知发送状态、重试和失败记录。

#### B. 没有目标项目式仪表盘

当前项目的源状态页和搜索页信息很丰富，但缺少：

- 总热点数、今日新增、紧急/重要热点数；
- 按来源的统计；
- 所有关键词的实时热点流；
- 一个全局的“立即扫描”按钮。

#### C. 每条结果缺少“关键词是否直接命中”字段

当前项目有规则相关性、AI 相关性和可信度，但前端不能直接筛选“标题/摘要是否直接提到关键词”。目标项目用 `keywordMentioned` 做了这个产品信号。

这项能力可以安全补充：它描述“文本匹配信号”，不应被包装为事实判断。

#### D. 没有 Agent Skills / 报告生成入口

目标项目把热点查询封装成可被 Cursor、VS Code Copilot、Claude Code 等调用的技能包。当前项目只有 Web API，没有面向 Agent 的稳定 JSON/Markdown 报告接口或 CLI。

### 5.2 数据源缺口

当前项目和目标项目不是简单的“少几个源”，而是侧重点不同：

| 目标项目侧重 | 当前项目侧重 |
|---|---|
| Twitter/X、搜狗、微博热搜、社交传播 | arXiv、掘金、36 氪、Bing RSS、B 站 WBI |
| 社交热度和账号内容 | 研究/技术/商业信息与源可靠性 |
| 付费/第三方 Twitter API | 尽量使用免费 API 或可降级接口 |

若必须做出和目标项目“看起来一样”的来源覆盖，至少需要：

1. Twitter/X 适配器（目标实现依赖 `twitterapi.io` 和 `TWITTER_API_KEY`）；
2. 搜狗适配器；
3. 微博关键词匹配模式（当前微博仅声明 `trending`，不会把整张热搜榜错误地当成关键词搜索结果）；
4. 可选的 B 站账号检测与账号视频采集。

Google、DuckDuckGo 不建议作为第一批补齐项：目标项目本身也未把它们接入默认定时链路，且 HTML 结构和反爬风险会增加维护成本。

### 5.3 AI 语义差异

目标项目每条热点保存：

- `isReal`；
- `relevance`；
- `relevanceReason`；
- `keywordMentioned`；
- `importance`；
- `summary`。

当前项目保存的是：

- `relevance`、`importance`；
- `credibility` 和 `credibilityReasons`；
- `tags`；
- run 级别的流式摘要。

两者的差异不是简单的字段少，而是产品定位不同：

- 目标项目更像“先让 AI 过滤，再展示热点”；
- 当前项目更像“尽量保留内容，用可信度参考和依据帮助用户判断”。

建议增加 `keyword_mentioned`，但把 `isReal` 改造成更谨慎的 `reality_signal`（例如 `unverified / likely_real / likely_misleading`），或至少在 UI 中明确“AI 风险判断，不是事实核查”。如果为了兼容目标项目 API 必须保留 `isReal`，应允许 `null`，并展示判断依据。

### 5.4 运行时设置和多用户

目标项目有 `/api/settings`，当前项目主要依赖环境变量。两者目前都没有真正的登录、多租户、用户级权限和用户级配额，所以“多用户”不是当前对齐目标的必要条件，可以放到后续阶段。

## 6. 建议的改进路线

### P0：补齐用户能感知的产品闭环

| 改进项 | 建议实现 | 主要文件/模块 | 验收标准 |
|---|---|---|---|
| 仪表盘 | 新增 Dashboard 页；聚合总量、今日新增、重要/重大数量、来源分布、最近热点 | `server/src/routes/stats.ts`、`web/src/pages/DashboardPage.tsx` | 打开首页即可看到监控状态和最新热点，不必先输入查询词 |
| 全局立即扫描 | 在现有队列上增加“全部启用关键词入队”接口；不要绕过队列直接执行 | `server/src/routes/keywords.ts`、`server/src/jobs/queue.ts` | 点击一次后返回入队数量；重复点击不会重复排队 |
| 通知中心 | 新建 `notifications` 表和 API，支持未读数、列表、已读、删除、清空；复用现有 WS 事件 | `server/src/services/notifications.ts`、`server/src/routes/notifications.ts`、`web/src/components/NotificationsPanel.tsx` | 刷新页面后通知仍在；断线重连不重复；可标记已读 |
| 邮件通知 | 以 outbox/队列方式异步发送 SMTP；只对新增且达到阈值的内容发送；记录成功/失败和重试 | `server/src/services/email.ts`、`server/src/jobs/worker.ts`、`server/.env.example` | 抓取不被 SMTP 阻塞；失败可重试；同一 URL/事件不重复发信 |
| 关键词命中字段 | 在 `results` 加 `keyword_mentioned`、可选 `match_reason`；批量评估一次返回；增加筛选器 | `server/src/db/schema.sql`、`server/src/ai/schemas.ts`、`server/src/ai/evaluate.ts`、`web/src/types.ts` | 可以按“直接命中/未直接命中”筛选，AI 关闭时有规则 fallback |
| 设置页 | 运行时可改非秘密设置：通知开关、重要性阈值、默认源、摘要开关；密钥仍放环境变量 | 新增 `settings` 表/路由/页面 | 修改后重启仍生效；页面不回显 API key/SMTP 密码 |

### P1：接近目标项目的特色能力

| 改进项 | 建议实现 | 注意事项 |
|---|---|---|
| Twitter/X | 按现有 `SearchProvider` 接口新增适配器；支持 `TWITTER_API_KEY`、分页、质量过滤、明确的“未配置/配额不足”状态 | 需要第三方 API 费用、服务条款和隐私合规评估；不要把空数组当成“没有热点” |
| 搜狗 | 新增 HTML parser + fixture + 限流/熔断；失败时返回源状态 | HTML 结构容易变化，必须沿用当前 fixture 和静默失效告警机制 |
| 微博关键词匹配 | 复用热搜缓存，在本地按关键词做双向匹配；仍保持 `trending` 与 `search` 能力分离 | 不要把整榜结果标记成任意关键词的相关结果 |
| B 站账号检测 | 先查用户，再抓账号最新视频；将账号元数据作为可选结果上下文 | 需要额外请求和风控处理，建议作为可配置开关 |
| Agent Skill | 增加 `skills/hot-monitor/SKILL.md` 和一个 CLI：调用本项目 API，输出 JSON/Markdown 报告 | 复用 TypeScript Provider 管道，不要再复制一套 Python 爬虫；脚本应能解释源失败 |
| 目标风格 UI | 在现有可访问组件上增加仪表盘视觉层、动效和通知抽屉 | 先完成信息架构，再做装饰性动效；不牺牲移动端和键盘可用性 |

### P2：长期运行和扩展

- 增加认证、用户隔离、每用户关键词和 AI 预算；当前 schema 已预留 `user_id`，可以渐进接入；
- 将 Provider 配置、配额和健康指标做成可管理资源；
- 需要多实例时，把 SQLite 任务队列迁移到 Postgres/Redis，并将 WS 广播改为共享 pub/sub；
- 增加指标监控：每源成功率、P50/P95 延迟、空结果率、AI 每次 run 成本、通知送达率；
- 增加数据保留策略和导出/删除能力，尤其是外部平台内容和邮件地址的隐私处理。

## 7. 推荐的数据模型补充

### 7.1 结果表

在现有 `results` 表上增加或确认以下字段：

```text
keyword_mentioned   INTEGER NULL       -- 规则/AI 判断是否直接命中关键词
match_reason        TEXT NULL          -- 可选，给用户看的短依据
reality_signal      TEXT NULL          -- unverified/likely_real/likely_misleading
reality_reason      TEXT NULL
```

不要直接删除当前的 `credibility`、`cross_refs` 和 `credibility_reasons`。它们解决的是来源印证和证据透明度，与“文本是否命中”不是同一个维度。

### 7.2 通知表

建议使用事件/投递分离的模型，避免邮件发送失败影响 WebSocket：

```text
notifications
  id, keyword_id, run_id, result_id
  type                -- keyword_update / important_result / system
  title, body
  read_at
  created_at

notification_deliveries
  id, notification_id, channel       -- websocket / email
  status                              -- pending/sent/failed
  attempts, next_attempt_at, last_error
  dedup_key, sent_at
```

抓取事务只负责写入通知和投递任务；worker 负责发送。这样可以同时满足目标项目的“即时邮件”和当前项目的“任务可恢复”设计。

## 8. 不建议直接复制目标项目的部分

1. **逐条调用 AI**：目标项目 `batchAnalyze` 只是限制并发为 3，并不是真正的批量请求；当前项目 top 30 一次评估更省成本，也更容易横向比较重要性。
2. **裸 `node-cron`**：没有持久化锁、重试和崩溃恢复；当前 SQLite queue 应保留。
3. **硬删除关键词和热点**：当前软删除与 run 快照更适合回看历史，也避免误删已付费的 AI 结果。
4. **offset 分页**：AI 异步更新分数时可能跳过或重复；当前游标分页更稳。
5. **把 `isReal` 当事实核查**：模型只能给风险判断和证据线索，不能证明新闻真假。
6. **直接复用 HTML 爬虫**：目标项目的 Bing/Google/搜狗解析依赖页面结构，当前 Bing RSS 和 Provider 健康保护的思路更适合作为长期基础。
7. **把源失败转换成空结果**：空数组会让用户误以为“没有热点”；应保留当前的 `status/error/stale cache/zero streak` 语义。

## 9. 对齐后的推荐用户流程

```text
打开首页
  ↓
仪表盘显示：今日新增、重大热点、各源健康、未读通知
  ↓
点击“立即扫描”或等待关键词定时任务
  ↓
先展示本地历史，再通过 WebSocket 增量展示实时结果
  ↓
规则初排 → AI 批量评分 → 摘要流式生成
  ↓
新增且达到阈值的结果：站内通知 + WebSocket；可选邮件
  ↓
用户按来源/时间/相关性/可信度/直接命中筛选
  ↓
Agent Skill 或报告按钮导出 Markdown
```

## 10. 完成“相近功能”的验收清单

### 必须达到

- [ ] 可以添加、编辑、启停、删除多个关键词；每个关键词能单独设置间隔和来源；
- [ ] 可以手动扫描单个关键词，并支持全局一键扫描；
- [ ] 至少 6 个源并发采集，单源失败不会让整次任务失败；
- [ ] 结果有 URL 去重、跨源合并、规则排序和 AI 可选降级；
- [ ] 定时任务只通知新增内容，重复执行不会重复通知；
- [ ] 页面有仪表盘、热点列表、筛选/排序和通知未读数；
- [ ] 支持 WebSocket 实时更新，断线后能补回事件；
- [ ] 支持 SMTP 邮件通知，并且发送失败可重试；
- [ ] 每条结果能看到相关性、重要性、可信度/风险提示、关键词直接命中状态和依据；
- [ ] 没有 AI key 或达到预算上限时，列表仍可用且明确显示降级原因；
- [ ] 有可运行的 Agent Skill/CLI，可输出 JSON 或 Markdown 报告。

### 上线前应验证

- [ ] `npm run build`；
- [ ] `npm test`；
- [ ] 每个 Provider 至少有成功、空结果、超时、上游结构变化 fixture；
- [ ] SMTP、Twitter key、AI key 缺失时分别验证降级路径；
- [ ] 重启服务后未完成任务、未发送通知和待补偿 WS 事件不会丢失；
- [ ] 在同一关键词连续运行多次，确认历史页不会产生大量重复条目；
- [ ] 对 `isReal`/`reality_signal` 的 UI 文案进行人工审核，避免误导为事实核查。

## 11. 最终建议

如果目标是**学习或复刻鱼皮项目的产品形态**，推荐按以下顺序投入：

1. 先做 Dashboard + 通知中心 + 邮件，这是用户最容易感知的差异；
2. 再补 `keywordMentioned`/风险信号和全局扫描；
3. 然后接入 Twitter、搜狗和 Agent Skill；
4. 最后再做赛博朋克视觉、账号检测和多用户。

如果目标是**打造长期稳定的热点监控服务**，当前项目的架构不需要向目标项目回退。应保留当前的 Provider 保护、批量 AI、预算熔断、任务队列、FTS5、游标分页、软删除和断线补偿，只在其上增加目标项目缺少的通知、仪表盘和 Agent 入口。

## 12. 参考资料

### 当前项目

- [README.md](./README.md)
- [PLAN.md](./PLAN.md)
- [Provider 注册](./server/src/providers/index.ts)
- [搜索管道](./server/src/pipeline/search.ts)
- [排序与去重](./server/src/pipeline/rank.ts)
- [关键词任务队列](./server/src/jobs/queue.ts)
- [定时 Worker](./server/src/jobs/worker.ts)
- [数据库结构](./server/src/db/schema.sql)
- [前端搜索页](./web/src/pages/SearchPage.tsx)

### 目标仓库

- [README](https://github.com/liyupi/yupi-hot-monitor/blob/master/README.md)
- [定时热点检查](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/jobs/hotspotChecker.ts)
- [国际搜索源](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/services/search.ts)
- [中文搜索源与账号检测](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/services/chinaSearch.ts)
- [Twitter 适配器](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/services/twitter.ts)
- [AI 服务](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/services/ai.ts)
- [热点 API](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/routes/hotspots.ts)
- [通知 API](https://github.com/liyupi/yupi-hot-monitor/blob/master/server/src/routes/notifications.ts)
- [技能包](https://github.com/liyupi/yupi-hot-monitor/tree/master/skills/hot-monitor)
