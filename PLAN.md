# AI 热点查询 — 规划 v5（完整产品形态）

## 一、定位

关键词驱动的多源热点聚合平台。三层服务：

| 服务 | 职责 |
|---|---|
| **采集服务** | 多源 fan-out 抓取（实时查询 + 定时调度两个入口） |
| **AI 分析服务** | Query Expansion、相关性评分、重要性分级、可信度参考、智能摘要 |
| **展示服务** | 多维排序、多维筛选、游标分页、站内全网搜索 |

**核心简化**：首页 trending、用户实时查询、关键词定时抓取，三者共用同一条 Provider 管道，只是触发方式不同。

**假设**：先按**单人自用**设计（无登录、无多租户），但 `keywords` / `queries` 表预留 `user_id` 字段。要做多用户时补认证中间件 + WS 连接按用户路由 + 每用户配额即可，不用改数据模型。

## 二、数据源

> ✅ **M1 已实现并实测（2026-08-11）**。下表已按实测结果修订，不再是推测。

| Provider | 接入方式 | 难度 | 阶段 |
|---|---|---|---|
| **HackerNews** | Algolia API — 免费无 key | ⭐ | ✅ M1 |
| **掘金** | `api.juejin.cn/search_api/v1/search` — 反爬弱 | ⭐ | ✅ M1 |
| **Bing** | `bing.com/search?q=...&format=rss` — **RSS 端点，非爬 HTML** | ⭐ | ✅ M1 |
| **arXiv** | `export.arxiv.org/api/query` — 免费无 key | ⭐ | ✅ M1 |
| **B站** | `api.bilibili.com/x/web-interface/wbi/search/type` — **WBI 签名** | ⭐⭐⭐ | ✅ M5 |
| **36氪** | `gateway.36kr.com` 搜索 API | ⭐⭐ | ✅ M5 |
| **微博** | 热搜榜 `ajax/side/hotSearch`（**仅 trending，不支持关键词搜索**） | ⭐⭐ | ✅ M5 |
| **知乎** | `api/v4/search_v3` — 需 `x-zse-96` 签名 | ⭐⭐⭐⭐ | 待定 |
| **X / Twitter** | ~~复用 Bing + `site:x.com`~~ **方案作废，见下** | — | 需另找路径 |
| **Google** | 爬虫 + 住宅代理池 + 可能需 Playwright | ⭐⭐⭐⭐⭐ | 可选 |

### M1 实测推翻的三个假设

**1. Bing 不需要爬 HTML —— 有 RSS 端点。**
普通 UA 直接请求 `bing.com/search` 的 HTML 返回**人机验证页**（`<div class="captcha">`），先取 cookie 再请求同样如此。但同一 URL 加 `&format=rss` 稳定返回 200，含 `title/link/description/pubDate`，不触发验证。
**连带影响：M1 不需要任何 HTML 爬虫，cheerio 和 Playwright 都不用装。**

Bing RSS 的三条硬限制（都已实测）：
- 固定 10 条，`&first=11` 翻页参数被忽略，返回与第一页完全相同
- **所有查询算子被剥离**：`site:reddit.com kubernetes` 会返回 kubernetes.io，引号精确匹配同样失效
- **必须显式带 `&mkt=zh-CN&setlang=zh-Hans`**。不带时默认落到 zh-TW 市场，中文查询退化成单字匹配 —— 搜「大模型」返回的是「大考中心」「大創」这类只含「大」的结果，相关性全为 0。加上参数后恢复正常。这是最隐蔽的一个坑：**条数正常、HTTP 200、解析器不报错，只是结果全不相干**，靠监控条数根本发现不了。

**2. X/Twitter 的免费路径断了。**
原计划「Bing + `site:x.com` 降级」依赖算子，而 Bing RSS 剥离算子。备选路径也已实测：DuckDuckGo（`html.` 与 `lite.` 两个端点）返回 202 挑战页，Mojeek 返回空结果。**X 暂时没有可用的免费路径**，M1 由 arXiv 顶替名额。

**3. arXiv 值得进 M1。**
免费、无 key、无反爬，对「AI 热点」这个场景是权威度最高的一手信源（`authority: 0.9`）。缺点是**慢且不稳**：实测单次 15–30s，偶发超时。已按此设置不重试并交给熔断兜底。


## 三、架构总览

```
                  ┌─ 实时查询（用户输入）
   三个触发入口 ──┼─ 关键词定时抓取（每 N 分钟，可配）
                  └─ 首页 trending（cron 预设关键词）
                            ↓
              ┌─────────────────────────┐
              │  ① Query Expansion      │  Haiku，强缓存 7d
              └─────────────────────────┘
                            ↓
              ┌─────────────────────────┐
              │  ② Provider fan-out     │  并发 + 限流 + 熔断
              └─────────────────────────┘  ← WS 推送：每源到达即推
                            ↓
              ┌─────────────────────────┐
              │  ③ 归一化 → 去重 → 初排 │  纯计算，无 LLM
              └─────────────────────────┘  ← WS 推送：初排列表
                            ↓
              ┌─────────────────────────┐
              │  ④ AI 批量评估          │  Sonnet 一次调用，top 30 条
              │  相关性+重要性+可信度   │  同时返回三个维度
              └─────────────────────────┘  ← WS 推送：重排后列表
                            ↓
              ┌─────────────────────────┐
              │  ⑤ 智能摘要             │  Sonnet 流式
              └─────────────────────────┘  ← WS 推送：摘要 token 流
                            ↓
                      落库 + 缓存
```

**LLM 调用总数：每次查询 3 次**（Expansion 命中缓存时 2 次）。这是成本控制的核心。

## 四、AI 分析服务

### 1. Query Expansion — Haiku，查询前，强缓存

```ts
输入: "Sora"
输出: {
  expanded: ["Sora", "OpenAI 视频生成", "text-to-video", "AI 视频模型"],
  intent: "product",           // product | paper | company | policy | person
  language: "zh"               // 决定给哪些 Provider 派发
}
```

- 同一关键词扩展结果长期有效，**缓存 TTL 7 天**，绝大多数查询不产生这次调用
- 扩展词分派：英文词派给 HN/Bing，中文词派给掘金/B站
- 失败降级为原词直查，不阻塞主流程

### 2. 批量评估 — Sonnet 一次调用，同时打三个维度

**关键优化**：不逐条调用。去重后 top 30 条（标题+摘要+来源+互动数+交叉印证数）一次性送入，structured output 返回数组：

```ts
Array<{
  idx: number
  relevance: number        // 0-100 与查询意图的相关度
  importance: 'critical' | 'high' | 'medium' | 'low'
  credibility: 'high' | 'medium' | 'low'
  credibilityReasons: string[]   // 必须给依据，不能只给结论
  tags: string[]
}>
```

成本从 `30 × 单条调用` 降到 `1 × 批量调用`，差 30 倍。

**重要性分级依据**（写进 prompt）：是否涉及重大发布/突破、影响范围、是否一手信源、时效性。

### 3. 可信度参考（原「真实性判断」— 定位需调整）

**LLM 无法验证事实真伪，做不了真正的 fact-check。** 强行标注「真/假」会误导用户。本方案做**可信度启发式分级**，依据四个信号：

| 信号 | 来源 | 说明 |
|---|---|---|
| **多源交叉印证数** ⭐ | `dedup_group` 内独立来源数量 | **最强且客观**，我们已免费拥有 |
| 来源权威度 | 静态配置表 | 官方博客 > 主流媒体 > 社区 > 匿名 |
| 措辞信号 | LLM 判断 | 标题党、情绪化、绝对化措辞 → 降级 |
| 一手出处 | 是否含原始链接/论文/公告 | 有 → 升级 |

**产品要求**：
- UI 文案用「可信度参考」，不用「真实性判断」
- 必须展示 `credibilityReasons`（如「3 个独立来源报道 · 含 arXiv 原文链接」）
- 低可信度**不隐藏内容**，只加标记 —— 我们没有资格替用户做事实裁决

### 4. 智能摘要 — Sonnet 流式

取重排后 top 20，一次调用，structured output + 流式：

```ts
{
  overview: string          // 3-5 句：围绕该关键词最近发生了什么
  themes: Array<{ title: string; detail: string; refs: number[] }>
  timeline?: Array<{ date: string; event: string }>
  relatedQueries: string[]
}
```

### 5. 成本护栏

- 系统提示词 + 分级标准走 **prompt caching**
- AI 结果随 run 落库，同关键词 TTL 内直接复用
- **每日调用上限熔断** → 超限降级为「聚合列表 + 规则排序，无 AI 评分与摘要」，产品仍可用
- 定时任务走 **Message Batches API**（非实时，成本约减半）

## 五、关键词管理 + 定时调度 + WebSocket 推送

### 关键词模型

原 `subscriptions` 直接改名为 `keywords`。在这个产品里「订阅一个关键词」和「管理一个关键词」是同一件事，用户的心智模型是**「我关注的关键词列表」**，多一层间接没有价值。

```
keywords: id, user_id(预留), text, text_norm(UNIQUE), enabled,
          interval_minutes, providers(json), notify, note, tags(json),
          last_run_at, next_run_at, created_at, updated_at, deleted_at
```

### CRUD 背后的五个决策（比 CRUD 本身重要）

**1. 规范化去重** — `text_norm` = trim + 小写 + 全角转半角 + 折叠连续空格，建 UNIQUE 索引。「　Sora 」和「sora」视为同一个。重复添加时**返回既有项而非报错**，前端高亮定位过去。

**2. 删除默认软删** — 历史结果和 AI 摘要是花了 LLM 的钱换来的，硬删会一起丢。默认 `deleted_at` 软删：退出列表与调度，历史 run 仍可回看、仍能被站内搜索命中。`DELETE ?purge=true` 才连历史一并清除，前端需二次确认。

**3. 改名后的历史归属** — `search_runs` 增加 `keyword_text` **快照字段**。否则用户把「Sora」改成「Sora 2」后，回看三个月前的记录会显示成新名字，历史数据失真。run 存当时的文本，`keyword_id` 仍关联以便追溯。

**4. 启停语义** —
- `enabled=false`：停止自动调度、不再 WS 推送
- 历史数据保留，站内搜索仍可检索
- **手动触发仍允许** —— 停用只影响自动调度，不影响按需查询

**5. 改配置的副作用** — 改 `interval_minutes` 或从停用切回启用时，必须**重算 `next_run_at`**。启用时设 `next_run_at = now`（立即跑一次），让用户马上看到反馈，而不是干等 30 分钟。

另：关键词攒到几十个后，**批量启停/删除**是刚需。

### 定时调度

- 间隔可配，**最小 30 分钟**（更短显著抬高封禁风险，UI 层限制）
- cron 每分钟扫 `next_run_at <= now AND enabled AND deleted_at IS NULL` → 入 `jobs` 表 → worker 消费
- 复用 SQLite 任务表：失败指数退避重试，进程重启可恢复，不重复付 LLM 的钱
- **相同 `text_norm` 合并执行**：N 个相同关键词只跑一次抓取，结果分发给所有关注者

### 增量判定（容易漏但很关键）

定时抓取的价值是告诉用户「**有什么新的**」，不是每 30 分钟重推一遍全量。

```
keyword_seen: keyword_id, url_hash, first_seen_at
```

- 每次 run 结果与 `keyword_seen` 比对，只有**新增条目**标记 `is_new`
- **无新增则不推送**，避免打扰
- 推送内容：新增条数 + top 3 标题 + 重要性最高项

### WebSocket 协议

**统一用 WS，不再用 SSE。** 定时推送必须长连接，再维护一套 SSE 是重复；且 WS 双向可支持「取消进行中的查询」，SSE 做不到。Hono 侧用 `@hono/node-ws`。

```ts
// client → server
{ type: 'search', requestId, q, providers?, filters? }
{ type: 'cancel', requestId }
{ type: 'ping' }

// server → client（✅ 已实现，M2 在原协议上补了三条，见第十节的偏离表）
{ type: 'search:expanded', requestId, zh, en, intent, origin }  // 各源实际搜什么词
{ type: 'search:partial',  requestId, sourceId, results }   // 每源到达即推
{ type: 'search:ranked',   requestId, results, stats }      // 去重 + 初排（规则分）
{ type: 'search:scored',   requestId, results }             // AI 评估后重排
{ type: 'search:summary',  requestId, delta }               // 摘要 overview 逐字
{ type: 'search:summary:done', requestId, summary, reused } // 主题/时间线/相关查询
{ type: 'search:done',     requestId, runId }
{ type: 'ai:status',       requestId?, available, reason, text }  // AI 降级说明
{ type: 'provider:status', sourceId, status }               // 熔断/超时通知
{ type: 'keyword:update',  keywordId, newCount, topItems }  // 定时抓取有新增
{ type: 'pong' }
```

**连接可靠性**（WS 相比 SSE 多出来的功课，必须做）：
- 30s 心跳 ping/pong，超时判定断线
- 客户端指数退避重连（1s → 2s → 4s，上限 30s）
- **断线补偿**：重连带 `lastSeenAt`，服务端补推期间错过的更新（结果已落库，不会丢）

## 六、展示服务

### 两种搜索必须区分清楚

| | 实时搜索（fan-out） | 站内全网搜索（FTS5） |
|---|---|---|
| 数据 | 去各源现抓 | 检索已入库的历史结果 |
| 延迟 | 3–10s | < 50ms |
| 成本 | 有（爬虫配额 + LLM） | 零 |

**推荐交互**：回车后**先秒出站内 FTS5 结果**，同时后台 fan-out 拉新的，新结果到达后从顶部插入并高亮。体验最好，也天然摊平爬虫压力。

站内搜索用 SQLite FTS5，中文用 `tokenize='trigram'`（默认按空格分词对中文无效）。

### 多维排序

`综合分（默认）| 时间 | 热度 | 相关性 | 重要性 | 可信度`

```
score = 0.30 × AI相关性
      + 0.25 × AI重要性（映射为数值）
      + 0.20 × 时效衰减（半衰期 48h）
      + 0.15 × 归一化互动量（各源内 z-score，避免 HN points 与 B站播放量直接相加）
      + 0.10 × 可信度
```

系数放配置文件，便于调参。

### 多维筛选

来源 · 时间范围 · 重要性等级 · 可信度等级 · 标签 · 语言 · 关键词 · 是否新增(`is_new`)

支持组合，全部落到 `results` 表索引上。

### 分页

**游标分页**（`(score, id)` 复合游标），不用 offset —— 结果集会随 AI 评分异步写回而变动，offset 会导致条目重复或跳过。

### 异步评分的 UI 处理

`results.ai_status` ∈ `pending | done | failed`。前端对 pending 条目展示占位骨架，评分到达后**原地更新，不整页重排**（避免用户正在阅读时内容跳走）。

## 七、数据模型（SQLite + WAL）

```
keywords          id, user_id, text, text_norm(UNIQUE), enabled, interval_minutes,
                  providers(json), notify, note, tags(json),
                  last_run_at, next_run_at, created_at, updated_at, deleted_at
keyword_seen      keyword_id, url_hash, first_seen_at
keyword_updates   id, keyword_id, keyword_text(快照), new_count,
                  top_items(json), created_at
queries           id, user_id, keyword_norm, created_at, hit_count
query_expansions  keyword_norm, expanded(json), intent, language, expires_at
search_runs       id, query_id, keyword_id, keyword_text(快照), trigger,
                  started_at, finished_at, status
results           id, run_id, source_id, title, url, snippet, author, published_at,
                  metrics(json), dedup_group, is_new, ai_status,
                  relevance, importance, credibility, credibility_reasons(json),
                  tags(json), score
summaries         run_id, overview, themes(json), timeline(json), model, tokens
results_fts       FTS5 (title, snippet) tokenize='trigram'
cache             keyword_norm, source_id, payload(json), expires_at
provider_health   source_id, last_ok_at, fail_count, circuit_open_until, last_result_count
rate_limits       source_id, window_start, count
jobs              id, type, payload, status, attempts, run_at, locked_at, last_error
llm_usage         date, model, calls, input_tokens, output_tokens, cost_estimate
```

索引：`results(run_id, score)`、`results(importance)`、`results(published_at)`、`results(source_id)`、`keywords(next_run_at) WHERE enabled AND deleted_at IS NULL`。

## 八、API（Hono + Zod + `hc` 类型客户端）

```
WS   /ws                          # 查询流式 + 定时推送（主通道）

# 关键词管理
GET    /api/keywords              # 列表：按启用状态/标签筛选，含上次执行与新增数
POST   /api/keywords              # 添加（text_norm 冲突时返回既有项，不报错）
PATCH  /api/keywords/:id          # 改文本/间隔/启停/备注/标签（自动重算 next_run_at）
DELETE /api/keywords/:id?purge=   # 默认软删保留历史；purge=true 连历史一并清除
POST   /api/keywords/:id/run      # 手动立即执行（停用状态也允许）
PATCH  /api/keywords/batch        # 批量启停/删除

# 搜索与展示
GET  /api/search?q=&mode=live|local
GET  /api/results                 # 多维排序/筛选/游标分页
     ?sort=score|time|heat|relevance|importance|credibility
     &sources=&importance=&credibility=&tags=&keywordId=&from=&to=&isNew=
     &cursor=&limit=
GET  /api/trending                # 首页快照 + 微博热搜榜
GET  /api/runs/:id                # 历史回看（可分享链接）

# 运维
GET  /api/providers               # 源健康状态
GET  /api/usage                   # LLM 用量与成本
```

后端 Zod 定义 schema，前端 `hc<AppType>()` 推导类型，不手写接口定义。

## 九、前端（React + Vite + TanStack Query + Tailwind）

1. **搜索页**：站内结果秒出 → 实时结果插入高亮 → AI 摘要流式 → 评分到达原地更新
   - 筛选侧栏（多维）+ 排序下拉 + 无限滚动（游标分页）
   - 每条结果：标题、来源徽标、时间、互动数、**重要性标签**、**可信度标记 + 依据**
2. **关键词管理页**
   - 表格：关键词、启用开关、间隔、指定源、上次执行、新增数徽标、备注
   - 行内编辑 + 新增弹窗（重复时提示并定位到既有项）
   - 多选批量启停/删除；删除时区分「仅删关键词」与「连同历史数据」
   - 「立即执行」按钮，执行中显示进度
3. **首页**：trending 快照 + 热门搜索词 + 微博热搜榜
4. **源状态页**：健康灯、熔断状态、最近解析结果数
5. **用量页**：LLM 调用与成本趋势
6. 全局：WS 连接状态指示器、深浅色主题、移动端适配

## 十、里程碑

| 阶段 | 内容 | 产出 |
|---|---|---|
| **M1** ✅ 已完成 | Hono+Zod 骨架、SQLite schema、jobs 表 + worker、HttpClient（UA池/限流/熔断）、**HN + 掘金 + Bing + arXiv** 四源、**WS 通道**、**keywords CRUD**、React 搜索页 + 关键词管理页 | 能搜、能管关键词 |
| **M2** ✅ 已完成 | AI 分析服务：Query Expansion + 批量评估 + 流式摘要 + 成本护栏 | AI 能力全部上线 |
| **M3** ✅ 已完成（2026-08-13） | 展示服务：多维排序筛选、游标分页、FTS5 站内搜索、异步评分 UI | 信息组织完整 |
| **M4** ✅ 已完成（2026-08-13） | 定时调度、增量判定、WS 推送、心跳重连断线补偿、关键词管理页 | 定时热点闭环 |
| **M5** ✅ 已完成（2026-08-13） | B站（WBI）+ 36氪 + 微博热搜榜、解析器快照测试、源状态页、Docker 部署 | 可长期运行 |

M1 实际交付超出原计划：定时调度、增量判定、WS 推送、游标分页、FTS5 建表、关键词管理页都已一并落地（原属 M3/M4）。**Query Expansion 的价值也被 M1 实测抬高了**——中文关键词在 HN/arXiv 上必然零命中，英文词在掘金上同理，跨语种扩展不是锦上添花而是刚需。

M2 顺手补掉的 M3 内容：`tags` 维度筛选、`/api/usage` 用量接口、`/api/summaries/:runId`、异步评分的 UI 处理（骨架屏 + 原地更新 + 用户触发重排）。M3 已在 2026-08-13 收尾：回车后站内结果先出、实时结果置顶高亮并按 URL 合并，筛选侧栏与六维排序接入 `/api/results`，游标无限滚动完成；FTS5 对短词/特殊字符增加安全回退，历史重复 URL 默认折叠，并补齐内容语种与源内归一热度两个持久化维度。

M4 已在 2026-08-13 收尾：M1 提前落地的 SQLite 任务队列、每分钟调度、`keyword_seen` 增量判定与基础关键词 CRUD 经完整审计后补齐可靠性闭环。增量通知改为先写入 `keyword_updates` 再广播；客户端重连携带 `lastSeenAt`，服务端按顺序分页补推离线期间事件。关键词页补齐来源、通知、标签、备注、启停、执行进度、批量操作与软删/永久删除的完整交互。

M5 已在 2026-08-13 收尾：关键词搜索新增 B站与 36氪，微博以独立 `trending` 能力接入热搜榜，不会被误派到关键词 fan-out。七个解析器都有响应 fixture 与非空关键字段断言（36氪当前出口 TLS 不通，fixture 为兼容字段样本，待在可连通网络更新为现场快照）；新增源状态页展示熔断、连续空结果、配额、最近成功与错误。生产部署由 Hono 同端口托管 Vite 构建产物，Docker Compose 持久化 SQLite 并配置健康检查。

### M5 落地时补充的技术决策

| 决策 | 实际 | 原因 |
|---|---|---|
| Provider 能力模型 | 新增 `capabilities: search | trending`；微博只注册 `trending` | 微博热搜不支持关键词，若混入默认 Provider 列表会把整榜伪装成任意关键词的结果 |
| B站 WBI | nav 动态取 img/sub key，标准 mixin + MD5 签名；finger/spi 获取匿名 buvid | WBI key 会变，不能把 key 写死；匿名 cookie 是公开搜索请求的基本上下文 |
| B站风控语义 | `code=0` 但只有 `v_voucher` 时抛错，交给缓存/熔断降级 | 这是风控挑战，不是“查询正常但 0 条”；记成功会掩盖源已不可用 |
| 36氪解析 | 兼容 `itemList/templateMaterial` 与历史嵌套 list，按文章字段去重判定 | 非公开 API 字段容易小改；只写一条固定路径最容易静默空数组 |
| 微博热榜 | `/api/trending` 走独立 10 分钟缓存、限流与熔断 | 首页访问不应每次直打上游，热榜也需要与关键词搜索同等级的可靠性保护 |
| 源状态 UI | 文字 + 图标 + 色彩共同表达状态，30s 刷新，提供错误恢复 | 运维状态不能只靠红绿；需要兼顾色觉、键盘、移动端与深浅色主题 |
| 容器形态 | 单 Node 进程托管前端静态资源、API、WS；SQLite 单独持久卷 | 单人自用减少反向代理与多容器运维成本，同时保留 WAL 数据 |
| 真实联调结果 | 微博返回 50 条热搜；B站 fingerprint + WBI 返回 20 条视频；36氪当前环境 TLS 握手失败 | 新源可用路径已验证；上游限制会被显式识别为失败，单源降级不影响产品整体可用 |

### M4 落地时补充的技术决策

| 决策 | 实际 | 原因 |
|---|---|---|
| 断线补偿游标 | 通知事件使用严格单调的 `created_at`；客户端仅在收到事件/握手后推进本地 `lastSeenAt` | 只传连接时间无法判断最后实际收到哪条；同毫秒多事件还可能漏掉后一条 |
| 通知可靠性 | `keyword_updates` 先落库再 WS 广播，默认保留 7 天；重连按游标分批补推 | 进程重启、网络闪断都不能吞掉定时热点的核心产出 |
| 新连接基线 | 首次连接不回放旧历史，但服务端下发安全游标；后续连接只补这条游标之后的事件 | 避免第一次打开页面被历史通知轰炸，同时消除握手与首条通知之间的竞态 |
| 心跳语义 | 服务端每 30s 发 `ping`，客户端回 `pong`；无响应两轮后关闭，客户端 1s→30s 指数退避重连 | 区分应用消息与心跳响应，连接状态可被全局 UI 准确展示 |
| 任务 payload | `keyword:run` 只存 `keywordId + trigger`，worker 执行时读取最新文本与来源配置 | 排队期间改名/换来源时，不能继续拿陈旧 payload 抓取并写错历史快照 |
| 停用竞态 | worker 领取自动任务时再次检查 `enabled/deleted_at`；通知前再查一次当前状态 | 关键词在排队或抓取期间停用/删除后，不应继续自动执行或发通知 |
| 执行进度 | 关键词 DTO 合并 SQLite jobs 的 `pending/running/failed` 状态与重试信息 | “立即执行”不能只提示已排队，用户需要知道任务仍在等、正在跑还是失败 |
| 关键词页形态 | 桌面端数据工作台、移动端卡片；完整编辑弹窗与显式删除模式选择 | 宽表格在手机上不可用；原生 `confirm` 无法清楚表达软删与永久删除的成本差异 |
| 动效与可访问性 | 只用 transform/opacity 做进入、进度、通知和弹窗动效；44px 目标、焦点态、ARIA、`prefers-reduced-motion` | 保持交互流畅，同时避免布局抖动并照顾键盘与减弱动效用户 |

### M3 落地时补充的技术决策

| 决策 | 实际 | 原因 |
|---|---|---|
| 站内重复项 | `dedupe=true` 时按稳定 `url_hash` 折叠，保留当前排序下最优的一条 | 定时抓取会让同一文章跨 run 重复；不折叠时历史搜索很快被重复项淹没 |
| FTS 短词与特殊字符 | 长词转义后走 trigram FTS5；任一 token 少于 3 字符时回退 `LIKE AND` | trigram 无法命中「AI」等短词，原样传 `MATCH` 又会把引号/OR 当语法甚至抛错 |
| 热度排序 | 新增 `results.heat_score`，持久化源内 z-score 归一值 | `cross_refs` 是交叉印证，不是互动热度；两者必须保持独立维度 |
| 语言筛选 | 新增 `results.language`，按标题+摘要识别 `zh/en/mixed` | Bing 是双语源，只按 Provider 语种筛选会把中英文混在一起 |
| 前端结果合并 | 实时结果固定置顶并高亮，历史结果在下方游标加载，按规范化 URL 去重 | 同时满足「新结果从顶部插入」和「异步评分不让阅读位置跳动」 |

### M2 落地时偏离规划的技术决策

| 决策 | 原计划 | 实际 | 原因 |
|---|---|---|---|
| WS 协议 | `search:ranked` 兼表「AI 评估后重排」 | 拆成 `search:ranked`（初排）+ **`search:scored`**（AI 重排） | 合成一条前端就无法区分收到的是规则分还是 AI 分，也就无从决定要不要显示骨架屏。架构图里本来就是两个独立推送点 |
| 摘要推送 | 只有 `search:summary`（token 流） | 追加 **`search:summary:done`** | themes/timeline/relatedQueries 是结构化字段，没法按 token 流式给 |
| 摘要流的内容 | 直接把流式 token 推给前端 | **服务端增量解码 overview** 后再推 | structured output 流出来的是 JSON 文本，直接推等于让前端自己面对 `{"overview":"OpenAI 于` 这种半截字符串。schema 里 overview 排第一位就是为了它先生成完 |
| AI 结果复用 | 「同关键词 TTL 内直接复用」 | 按 **(keyword_norm, url_hash)** 逐条复用 | 相关性是**查询相关**的：同一篇文章在「Sora」下高度相关、在「Rust」下是噪声。只按 url_hash 复用会串味。为此给 `search_runs` 加了 `keyword_norm` 列 |
| Batches 的 idx 对应 | — | **提交时就把 row_ids 存进 `ai_batch_items`** | 批次最长 24 小时，回填时重查候选集，顺序未必还是提交时那个。idx 错位会让评分**静默地贴到错误的条目上**，无任何报错信号 |
| Batches 的阶段 | 一次提交 | **评估、摘要分两批** | 摘要要基于重排后的 top 20，而重排依赖评估结果，同一批次内没法串行 |
| 定时任务的通知时机 | — | **不等 AI 评分**，有新增就推 | 定时抓取的价值是「有什么新的」。为了等一个可能几小时后才回来的批次压着通知不发，等于把这个功能废掉 |
| 打分实现 | AI 到达后「重算」 | 抽出唯一的 `scoreAll`，实时与批量共用；`rescoreRun` 整 run 重算 | 互动量是**源内 z-score**，依赖同批其它条目的分布。只改被评过的那几条，分数体系会裂成新旧两半 |
| 前端重排 | 「原地更新，不整页重排」 | 原地更新 + **用户点按钮才套用新顺序** | 只更新字段的话用户永远看不到 AI 排序的价值；自动重排又违背「内容不能在眼皮底下跳走」。把决定权交给用户 |
| 测试基建 | — | vitest 需要给 `node:sqlite` 加 alias 垫片 | Vite 判断内置模块用 `builtinModules` 清单，而 `node:sqlite` 不在里面（只能带前缀 import），会被当成名为 `sqlite` 的 npm 包去解析并报错 |

### M2 修订：AI 厂商无关化（OpenAI 兼容接口）

M2 完成后按用户要求把 AI 层从 Anthropic 专有接口改成 **OpenAI 兼容接口** —— 用户只提供三件套：`AI_BASE_URL`（请求地址）+ `AI_API_KEY` + `AI_MODEL`（模型 id）。SDK 换成 `openai`，`@anthropic-ai/sdk` 移除。

| 决策 | 原实现（Anthropic） | 实际（OpenAI 兼容） | 原因 |
|---|---|---|---|
| 结构化输出 | `output_config: {format: json_schema}` + effort | `response_format`，**json_schema 被拒（400/422）自动降级 `json_object` 并记住**（一个进程内不再白试） | 不少兼容服务商（DeepSeek 等）只支持 json_object；每次先试再退会白白浪费一次请求。`AI_JSON_MODE` 可强制指定 |
| prompt caching | `cache_control` 断点显式控制 | 删除，system 保持逐字节稳定，交给服务端自动缓存 | 兼容接口没有标准的显式缓存参数；缓存是否生效靠用量页 cache_read 观察 |
| effort | low/medium/high 调推理强度 | 删除 | OpenAI 兼容无标准对应，schema + 提示词足够 |
| 模型配置 | 三阶段各自 claude 模型 | **单一 `AI_MODEL` 全链路共用**，`AI_EXPAND_MODEL` 等三个仍可单独覆盖 | 用户只提供一个模型 id |
| 成本估算 | Claude 官方价格表 | 价格表保留 + 未知模型套默认档；**`AI_PRICE_INPUT_USD_M` / `AI_PRICE_OUTPUT_USD_M` 可覆盖** | 各兼容服务商价差巨大，预算熔断按估算走，不填单价会失真 |
| Batches | 请求数组直投 `messages.batches` | **文件式**：JSONL 上传 → 建批次 → 轮询 → 下载结果文件；**服务商不支持时（400/401/403/404/405/422/501）自动降级并发 2 逐条实时调用** | 兼容服务普遍不提供 OpenAI 风格批次；降级保证定时任务在任何服务商上都不丢任务。五折记账只在真走批次时生效 |
| 流式摘要 | `messages.stream()` 的 text 事件（带缓存快照） | `chat.completions` 流式 + 自己累计全文，增量 overview 抽取逻辑不变；`include_usage` 不认的服务商退回估算用量 | 兼容服务字段差异大（DeepSeek 回复里有 reasoning_content），只认 `delta.content` |

凭据判定：三个 `ANTHROPIC_API_KEY` / auth token / ant profile 全删，只认 `AI_BASE_URL` + `AI_API_KEY` + `AI_MODEL` 三件套，任一为空即整条链路降级（聚合列表 + 规则排序）。

### M1 落地时偏离规划的技术决策

| 决策 | 原计划 | 实际 | 原因 |
|---|---|---|---|
| SQLite 驱动 | better-sqlite3 + Drizzle | **`node:sqlite` 内置模块 + 原生 SQL** | better-sqlite3 是原生模块，Node 24 无预编译包时回落 node-gyp 编译失败；npm 11 还默认拦截安装脚本。内置模块零编译零依赖，FTS5 + trigram 实测可用（SQLite 3.53.3）。代价：Node 要求提到 **≥22.5** |
| HTML 解析 | cheerio | **不需要** | Bing 改走 RSS 后 M1 无 HTML 爬虫 |
| XML 解析 | — | fast-xml-parser | Bing RSS 与 arXiv Atom 都要 |
| fan-out 超时 | 每源独立超时 | **追加全局截止闸（20s）** | 只设每源超时不够：`Promise.all` 仍会被最慢的源拖住。实测 arXiv 曾把整次查询拖到 61s |


## 十一、爬虫工程（自研路线的必须项）

- **统一 HttpClient**：UA 池轮换、随机间隔（3–8s 抖动）、超时、指数退避、Cookie jar
- **全局令牌桶限流**：每源独立配额（Bing ≤ 10 次/分钟）。超配额**不排队**，直接降级返回过期缓存并经 WS 告知前端
- **解析器快照测试**（最易翻车处）：HTML 改版时解析器**不报错、只静默返回空数组**。每个爬虫 Provider 存真实 HTML fixture 做单测；线上加「连续 3 次返回 0 条」熔断告警
- **缓存分层**：API 源 TTL 30min，爬虫源 TTL 2h
- **熔断**：连续失败 3 次 → 停用 30 分钟，前端源状态灯显示
- 技术选型：**cheerio + undici** 起步；Playwright 仅在做 Google 时引入

## 十二、风险

| 风险 | 应对 |
|---|---|
| **Bing 解析器静默失效** | fixture 快照单测 + 结果数为 0 告警 + 自动熔断 |
| **Bing 结果条数正常但全不相干**（M1 实测遇到） | 缺 `mkt` 参数时中文退化成单字匹配，条数与 HTTP 状态都正常，靠条数监控发现不了。已在 Provider 内固定按查询语种选市场；后续可加「整批相关性为 0」告警 |
| **IP 被封** | 令牌桶限流 + 缓存 TTL 2h + 最小间隔 30min + cron 低峰预热 |
| **关键词数增长吃光爬虫配额** | 相同 `text_norm` 合并执行 + 启用中的关键词总数上限 + 到达配额时按优先级排队到下一轮 |
| **可信度被误读为事实核查** | UI 文案「可信度参考」+ 强制展示依据 + 低可信不隐藏内容 |
| 误删关键词丢失历史 | 默认软删；`purge` 需二次确认 |
| WS 断线丢推送 | 心跳 + 指数退避重连 + `lastSeenAt` 断线补偿（结果已落库） |
| LLM 成本随查询量增长 | 3 次调用封顶 + 强缓存 + Batch API + 每日上限熔断降级 |
| AI 评分异步导致列表跳动 | `ai_status` 占位骨架，原地更新不整页重排 |
| 版权 | 只存标题/摘要/链接，不存正文；标注来源并跳转原文 |
