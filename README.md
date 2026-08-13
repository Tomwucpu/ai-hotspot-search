# AI 热点查询

关键词驱动的多源热点聚合平台。输入关键词 → 并发抓取多个信息源 → 归一化去重 → 排序展示；也可以把关键词加入关注列表，定时抓取、只在**有新内容时**推送。

当前进度：**M5 已完成**（详见 [PLAN.md](./PLAN.md)）。七个数据源、AI 分析、展示服务、定时热点闭环、源状态页与 Docker 部署均已接入。**没有 API key 也能用** —— 自动降级为聚合列表 + 规则排序。

## 环境要求

- **Node ≥ 22.5**（用了内置的 `node:sqlite`，无原生模块、无需编译）
- 七个数据源全部免费、无需 key；微博仅提供热搜榜，不参与关键词 fan-out
- AI 分析走 OpenAI 兼容接口，需要 `AI_BASE_URL` + `AI_API_KEY` + `AI_MODEL`（**可选**，不配就降级运行）

## 启动

```bash
npm install
cp server/.env.example server/.env   # 首次：填写 AI_BASE_URL / AI_API_KEY / AI_MODEL
npm run migrate       # 建表 + 补列（幂等，可重复执行）
npm run dev           # 后端 :8787 + 前端 :5173
```

打开 http://localhost:5173

单独启动：`npm run dev:server` / `npm run dev:web`
不想用 AI：`AI_ENABLED=false npm run dev:server`

**配置读 `server/.env`**（`dotenv`，`server/src/config.ts` 启动时加载）。系统环境变量 / `export` 的优先级高于 `.env`，无需改动文件即可临时覆盖。`.env` 已被 gitignore，key 不会进仓库。

### Docker

```bash
cp server/.env.example server/.env   # AI 可选；不配也能运行
docker compose up -d --build
```

打开 http://localhost:8787。SQLite 数据保存在命名卷 `hotspot-data`；容器内由 Hono 同端口托管前端、API 与 WebSocket。

## 数据源

| 源 | 方式 | 语种 | 权威度 | 备注 |
|---|---|---|---|---|
| HackerNews | Algolia API | en | 0.7 | 稳定，~1s |
| 掘金 | 搜索 API | zh | 0.5 | 需 gzip 解压 |
| Bing | `format=rss` 端点 | 双语 | 0.4 | 固定 10 条、不支持算子、必须带 `mkt` |
| arXiv | Atom API | en | 0.9 | 一手论文，慢（15–30s） |
| B站 | WBI 签名搜索 API | zh | 0.45 | fingerprint + WBI 实测可用；voucher 风控按失败熔断 |
| 36氪 | gateway 搜索 API | zh | 0.7 | 创投/商业媒体，非公开接口 |
| 微博 | `ajax/side/hotSearch` | zh | 0.35 | **仅热搜榜**，不支持关键词搜索 |

**Bing 走的是 RSS 而不是爬 HTML** —— 直接请求搜索页 HTML 会返回人机验证页。RSS 端点稳定返回且不触发验证，代价是固定 10 条、翻页和 `site:` 等算子全部失效。RSS 的 `pubDate` 是 Bing 索引/刷新时间，不是文章发布时间，系统只把它显示为“收录于”，不会用于时效排序。详见 `server/src/providers/bing.ts` 的注释。

## AI 分析服务

**每次查询最多 3 次 LLM 调用**，这是成本控制的核心。接口是 **OpenAI 兼容格式**，模型由你自己定（`AI_MODEL`），三个阶段默认共用一个模型，也可单独覆盖：

| 阶段 | 时机 | 省钱手段 |
|---|---|---|
| ① 检索词扩展 | 抓取**之前**（它决定每个源搜什么词） | 结果缓存 7 天，绝大多数查询不产生这次调用 |
| ② 批量评估 | 去重初排之后，top 30 一次调用 | 逐条调用要 30 次，差 30 倍 |
| ③ 流式摘要 | 重排之后，top 20 | 同关键词 6 小时内直接复用 |

② 一次返回相关性（0-100）、重要性（critical/high/medium/low）、可信度参考（high/medium/low + **必须给依据**）与标签。

**扩展词是按源语种分派的**：英文词发给 HackerNews/arXiv，中文词发给掘金，Bing 跟着原查询的语种走。M1 实测「大模型」在 HN/arXiv 上零命中，这不是锦上添花而是这两个源出不出结果的前提。每源只派一个词 —— 扩展出 3 个词就是 3 倍抓取量，而源配额是最紧的资源。

**Bing/掘金召回会经过最低相关性闸门**：它们可能只命中长查询里的一个普通字/词，例如把“胖东来许昌老店关闭”召回成“胖”的字典页或仅含“关闭”的旧技术文章。多词查询必须至少命中两个有效词；源状态会显示被过滤的噪声条数。中文源与 Bing 优先使用用户原词，避免 AI 扩展把具体事件压缩成宽泛短词。掘金没有可用的“最新”排序枚举，过滤后会先按真实 `ctime` 新到旧推送，再进入统一综合排序。

### 成本护栏

- **每日预算熔断**：超过 `AI_DAILY_BUDGET_USD`（默认 $2）后自动降级为聚合列表 + 规则排序，**不是报错**。成本按 `AI_PRICE_INPUT_USD_M` / `AI_PRICE_OUTPUT_USD_M` 或内置价格表**估算**，各服务商价差大时建议填实际单价
- **定时任务走文件式 Batches API**（JSONL 上传，全项五折）；服务商不支持批次接口时自动降级为逐条实时调用，任务不丢。实时查询走普通接口
- **结构化输出自动降级**：优先 `response_format` 的 `json_schema`，服务商不认（如 DeepSeek 只支持 `json_object`）就自动改用 `json_object` 并记住
- 结果随 run 落库，同关键词 TTL 内复用，不重复付钱
- 前端顶栏常驻「今日花销 / 上限」，`GET /api/usage` 给完整明细

### 降级路径（必须能跑通）

AI 关闭、没有凭据、预算用尽 —— 三种情况都走同一条路：结果照常展示，`ai_status` 标为 `skipped`，WS 推一条 `ai:status` 让前端说明原因。任何 AI 阶段抛异常也只是少了 AI 分量，不会让查询失败。

### 相关环境变量

完整模板见 **`server/.env.example`**（复制为 `server/.env` 后填写）。要点：

```
AI_BASE_URL=https://api.deepseek.com/v1   # 请求地址（/v1 结尾）
AI_API_KEY=sk-...                         # API key
AI_MODEL=deepseek-chat                    # 模型 id，三个阶段共用
AI_PRICE_INPUT_USD_M=0.27                 # 成本估算单价，按服务商填预算才准
AI_PRICE_OUTPUT_USD_M=1.1
```

全部阈值见 `server/src/config.ts`。

## 测试

```bash
npm test                              # 解析器快照 + 管道/展示查询 + AI/M4/M5 可靠性
npx tsx test/ai-dryrun.ts             # 打印三次调用的请求体，不发网络请求
npx tsx test/ai-dryrun.ts --live      # 真的调一次完整链路（会产生费用）
npx tsx test/ws-smoke.ts Sora         # WS 分阶段推送冒烟（需先起服务端）
npx tsx test/integration.ts           # 关键词五个决策 + 增量判定验收（需空库）
```

解析器快照测试用响应 fixture（`server/test/fixtures/`）守「上游改结构时解析器不报错、只安静返回空数组」这个失败模式。HN/掘金/Bing/arXiv/微博来自实测响应；B站解析结构已用实时列表验证；36氪因当前出口 TLS 握手失败，fixture 覆盖公开接口的兼容字段形态，仍需在可连通网络做一次现场快照更新。每个用例都断言条数 > 0。

AI 层单测**不发任何网络请求**（setup 里强制 `AI_ENABLED=false`），覆盖的是最容易出静默错误的几处：评分按 idx 回填时的错位、模型漏条/重复 idx/越界 idx、流式 JSON 被切在转义符中间、实时路径与批量路径算分是否一致。要看真实模型输出请用 `ai-dryrun.ts --live`。

## 结构

```
server/src/
  config.ts            所有阈值与权重集中在这里
  db/                  schema.sql + node:sqlite 薄封装（可重入事务、boolean 转换、幂等加列）
  http/                HttpClient（UA池/退避/解压/重定向）、令牌桶、熔断器
  providers/           七个源，解析逻辑与网络请求分离以便单测
  ai/                  client 可用性与记账、expand 扩展、evaluate 评估、
                       summarize 流式摘要、analyze 编排、batch Batches 通道
  pipeline/            rank 去重与打分、search fan-out 编排、rescore 重算、dto 行↔DTO
  jobs/                SQLite 任务队列 + worker + 调度器
  services/            关键词五个决策 + 增量通知持久化与断线补偿
  routes/              Hono + Zod 路由
  ws/hub.ts            WS 连接管理与广播
web/src/
  pages/SearchPage     WS 流式接收、多维排序、来源筛选、AI 评分原地更新
  pages/KeywordsPage   完整关键词配置、任务进度、批量操作、软删/永久删除
  pages/ProvidersPage  源健康、熔断、空结果告警、配额与最近错误
  components/SummaryPanel  摘要逐字显示 + 主题/时间线/相关查询
```

WS 消息流（一次实时查询）：

```
search:expanded → search:partial × N → search:ranked（规则分，可以开始读了）
              → search:scored（AI 重排，前端不自动跳动）
              → search:summary × N（overview 逐字）→ search:summary:done → search:done
```

## 几个刻意的设计选择

**删除默认软删。** 历史结果是花抓取配额换来的，硬删会一起丢。`DELETE /api/keywords/:id` 只是移出列表，历史仍可站内检索；`?purge=true` 才连历史一并清除，前端做二次确认。

**关键词改名要留快照。** `search_runs.keyword_text` 存执行当时的文本，否则把「Sora」改成「Sora 2」后，回看三个月前的记录会显示成新名字。

**停用只停自动调度。** 停用后不再定时抓取、不再推送，但历史保留、站内可搜、**手动触发仍然允许**。

**改间隔立即重算 `next_run_at`。** 否则会出现「间隔从 6 小时改成 30 分钟，却还要等 6 小时才生效」。重新启用时直接设为当前时间，立刻跑一次。

**定时抓取只推新增。** `keyword_seen` 按 url_hash 记账，无新增则完全不推送 —— 每 30 分钟重推全量会直接把人逼到关掉这个功能。

**通知先落库再广播。** `keyword_updates` 保存最近 7 天的新增事件。浏览器记录最后确认收到的 `lastSeenAt`，指数退避重连时带回服务端，离线期间错过的更新按时间顺序补推；第一次打开页面只建立基线，不回放全部历史。

**游标分页而非 offset。** AI 评分会异步改写 `score`，offset 分页在翻页过程中会重复或跳过条目。

**可信度是启发式参考，不是事实核查。** LLM 无法验证事实真伪。这里用四个信号做分级，最强的一个是客观的：`dedup_group` 内的独立来源数。UI 必须展示依据，低可信度**不隐藏内容**。

**AI 评分到达时只更新字段，不整页重排。** 评分是异步回来的，用户这时多半正在读第三条 —— 按新分数重排会让他正在看的内容毫无征兆地跳走。新顺序存着，由用户点「按新的综合分重排」自己决定什么时候套用。

**AI 不可用是降级不是错误。** 三种不可用（关闭 / 无凭据 / 预算耗尽）走同一条路径，产品照常可用。评估失败时把条目标成 `failed` 而不是留在 `pending`，否则前端的骨架屏会一直转下去。

**Batches 提交时就记下行 id。** 批次可能跑 24 小时，回填时重新查一遍候选集，顺序未必还是提交时那个 —— idx 一旦错位，评分会**静默地贴到错误的条目上**，没有任何报错信号。

## 已知限制

- Bing 每次查询固定 10 条，且不支持 `site:`、引号等算子
- B站 fingerprint + WBI 已实测返回搜索列表；部分云机房/出口 IP 仍可能触发匿名 voucher 风控，系统把它记为失败并进入缓存/熔断降级，不会误报“0 条正常”
- 36氪 gateway 在部分网络环境可能 TLS 握手失败；单源失败不影响其它源
- 微博只支持热搜榜，不能按关键词检索
- X/Twitter 暂无可用免费路径（原定的 `site:x.com` 方案因上一条作废）
- 每源只派一个扩展词，没有「一个关键词多词并搜」——源配额优先
- 定时任务的 AI 评分最长可能等 24 小时（Batches 的代价）；通知本身不等评分，有新增就立刻推
- 成本是**本地估算**，不是账单；真实费用以控制台为准
