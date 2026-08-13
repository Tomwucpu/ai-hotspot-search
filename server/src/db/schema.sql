-- AI 热点查询 — schema v1 (M1)
-- 所有时间戳统一为 epoch 毫秒整数，避免 SQLite 日期函数与时区的坑。

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── 关键词：用户「我关注的列表」，同时也是定时调度的驱动表 ──────────────
CREATE TABLE IF NOT EXISTS keywords (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          TEXT,                       -- 预留多租户，M1 恒为 NULL
  text             TEXT    NOT NULL,           -- 用户输入的原文，用于展示
  text_norm        TEXT    NOT NULL,           -- 规范化后的去重键
  enabled          INTEGER NOT NULL DEFAULT 1,
  interval_minutes INTEGER NOT NULL DEFAULT 60,
  providers        TEXT,                       -- json string[]；NULL = 全部启用源
  notify           INTEGER NOT NULL DEFAULT 1,
  note             TEXT,
  tags             TEXT    NOT NULL DEFAULT '[]',
  last_run_at      INTEGER,
  next_run_at      INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  deleted_at       INTEGER                     -- 软删标记
);

-- 决策1：text_norm 唯一。软删的行要能被同名新增复用，所以唯一索引只覆盖未删除行。
CREATE UNIQUE INDEX IF NOT EXISTS ux_keywords_norm
  ON keywords(user_id, text_norm) WHERE deleted_at IS NULL;

-- 调度扫描走的部分索引：软删与停用的行根本不进索引
CREATE INDEX IF NOT EXISTS ix_keywords_due
  ON keywords(next_run_at) WHERE enabled = 1 AND deleted_at IS NULL;

-- ── 增量判定：记录某关键词已经见过哪些 URL ────────────────────────────
CREATE TABLE IF NOT EXISTS keyword_seen (
  keyword_id    INTEGER NOT NULL REFERENCES keywords(id) ON DELETE CASCADE,
  url_hash      TEXT    NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (keyword_id, url_hash)
) WITHOUT ROWID;

-- ── 关键词增量通知：WS 断线后按 lastSeenAt 补推 ─────────────────────
-- 通知先落库再广播。这样进程重启或客户端短暂离线都不会吞掉「有新内容」事件。
CREATE TABLE IF NOT EXISTS keyword_updates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword_id   INTEGER NOT NULL REFERENCES keywords(id) ON DELETE CASCADE,
  keyword_text TEXT    NOT NULL,              -- 事件发生时的名称快照
  new_count    INTEGER NOT NULL,
  top_items    TEXT    NOT NULL,              -- json，最多三条
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_keyword_updates_created
  ON keyword_updates(created_at, id);

-- ── 查询历史（实时查询入口）──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS queries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT,
  keyword_norm TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  hit_count    INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_queries_norm ON queries(user_id, keyword_norm);

-- ── Query Expansion 缓存（M2 写入，M1 先建表）────────────────────────
CREATE TABLE IF NOT EXISTS query_expansions (
  keyword_norm TEXT PRIMARY KEY,
  expanded     TEXT NOT NULL,
  intent       TEXT,
  language     TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);

-- ── 一次抓取执行 ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS search_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  query_id     INTEGER REFERENCES queries(id) ON DELETE SET NULL,
  keyword_id   INTEGER REFERENCES keywords(id) ON DELETE SET NULL,
  keyword_text TEXT    NOT NULL,   -- 决策3：快照。关键词改名后历史仍显示当时的文本
  keyword_norm TEXT,               -- M2：AI 结果复用的匹配键（相关性是**查询相关**的，
                                   --     必须限定同一关键词才能复用，keyword_text 会被改名污染）
  trigger      TEXT    NOT NULL,   -- live | scheduled | manual | trending
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  status       TEXT    NOT NULL DEFAULT 'running', -- running | done | partial | failed
  stats        TEXT                                -- json：每源耗时/条数/错误
);
CREATE INDEX IF NOT EXISTS ix_runs_keyword ON search_runs(keyword_id, started_at DESC);
CREATE INDEX IF NOT EXISTS ix_runs_norm    ON search_runs(keyword_norm, started_at DESC);

-- ── 结果 ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS results (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id              INTEGER NOT NULL REFERENCES search_runs(id) ON DELETE CASCADE,
  source_id           TEXT    NOT NULL,
  title               TEXT    NOT NULL,
  url                 TEXT    NOT NULL,
  url_hash            TEXT    NOT NULL,   -- 规范化 URL 的 hash，跨 run 的稳定身份
  snippet             TEXT,
  author              TEXT,
  published_at        INTEGER,
  discovered_at       INTEGER,              -- 搜索源发现/刷新时间，不能冒充发布时间
  metrics             TEXT,               -- json {points,comments,views,likes}
  dedup_group         TEXT,               -- 同一事件的不同来源共享此值
  cross_refs          INTEGER NOT NULL DEFAULT 1,  -- 组内独立来源数 → 可信度最强信号
  is_new              INTEGER NOT NULL DEFAULT 0,
  ai_status           TEXT    NOT NULL DEFAULT 'pending', -- pending | done | failed | skipped
  relevance           REAL,
  importance          TEXT,
  credibility         TEXT,
  credibility_reasons TEXT,
  tags                TEXT,
  language            TEXT    NOT NULL DEFAULT 'mixed', -- zh | en | mixed；展示层筛选
  heat_score          REAL    NOT NULL DEFAULT 0.5,     -- 源内归一互动热度 0-1
  base_score          REAL    NOT NULL DEFAULT 0,  -- 无 AI 时的规则分（M1 用它排序）
  score               REAL    NOT NULL DEFAULT 0,  -- 综合分；AI 到达后覆写
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_results_run_score  ON results(run_id, score DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_results_published  ON results(published_at DESC);
CREATE INDEX IF NOT EXISTS ix_results_source     ON results(source_id);
CREATE INDEX IF NOT EXISTS ix_results_importance ON results(importance);
CREATE INDEX IF NOT EXISTS ix_results_language   ON results(language);
CREATE INDEX IF NOT EXISTS ix_results_heat       ON results(heat_score DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_results_urlhash    ON results(url_hash);

-- ── 摘要（M2）───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS summaries (
  run_id   INTEGER PRIMARY KEY REFERENCES search_runs(id) ON DELETE CASCADE,
  overview TEXT,
  themes   TEXT,
  timeline TEXT,
  related_queries TEXT,
  model    TEXT,
  tokens   INTEGER,
  created_at INTEGER NOT NULL
);

-- ── 站内全文检索：中文必须用 trigram，默认分词器按空格切对中文无效 ────
CREATE VIRTUAL TABLE IF NOT EXISTS results_fts USING fts5(
  title, snippet,
  content='results', content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS tg_results_ai AFTER INSERT ON results BEGIN
  INSERT INTO results_fts(rowid, title, snippet) VALUES (new.id, new.title, new.snippet);
END;
CREATE TRIGGER IF NOT EXISTS tg_results_ad AFTER DELETE ON results BEGIN
  INSERT INTO results_fts(results_fts, rowid, title, snippet)
    VALUES ('delete', old.id, old.title, old.snippet);
END;
CREATE TRIGGER IF NOT EXISTS tg_results_au AFTER UPDATE OF title, snippet ON results BEGIN
  INSERT INTO results_fts(results_fts, rowid, title, snippet)
    VALUES ('delete', old.id, old.title, old.snippet);
  INSERT INTO results_fts(rowid, title, snippet) VALUES (new.id, new.title, new.snippet);
END;

-- ── 源级缓存：按 (关键词, 源) 缓存原始结果，抵挡重复抓取 ──────────────
CREATE TABLE IF NOT EXISTS cache (
  keyword_norm TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  payload      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (keyword_norm, source_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_cache_expiry ON cache(expires_at);

-- ── 源健康 / 熔断 ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS provider_health (
  source_id          TEXT PRIMARY KEY,
  last_ok_at         INTEGER,
  last_fail_at       INTEGER,
  fail_count         INTEGER NOT NULL DEFAULT 0,
  circuit_open_until INTEGER,
  last_result_count  INTEGER,
  zero_streak        INTEGER NOT NULL DEFAULT 0,  -- 连续 0 条 → 解析器静默失效告警
  last_error         TEXT
) WITHOUT ROWID;

-- ── 令牌桶持久化窗口 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rate_limits (
  source_id    TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_id, window_start)
) WITHOUT ROWID;

-- ── 任务队列：替代裸 cron，给重试与崩溃恢复 ─────────────────────────
CREATE TABLE IF NOT EXISTS jobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  type         TEXT    NOT NULL,
  payload      TEXT    NOT NULL,
  dedup_key    TEXT,                      -- 同 key 的待执行任务只保留一条
  status       TEXT    NOT NULL DEFAULT 'pending', -- pending|running|done|failed
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_at       INTEGER NOT NULL,
  locked_at    INTEGER,
  locked_by    TEXT,
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_jobs_claim ON jobs(status, run_at);
CREATE UNIQUE INDEX IF NOT EXISTS ux_jobs_dedup
  ON jobs(dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('pending','running');

-- ── LLM 用量（M2）───────────────────────────────────────────────────
-- 缓存写入与缓存命中分列存：不区分这两档，「加了 prompt caching 反而更贵」看不出来。
CREATE TABLE IF NOT EXISTS llm_usage (
  date               TEXT NOT NULL,
  model              TEXT NOT NULL,
  calls              INTEGER NOT NULL DEFAULT 0,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_estimate      REAL    NOT NULL DEFAULT 0,
  PRIMARY KEY (date, model)
) WITHOUT ROWID;

-- ── Message Batches（M2）────────────────────────────────────────────
-- 定时任务不需要实时性，攒一批走 Batches API 成本减半。
-- 批次要跨进程重启存活：提交后进程挂掉，重启时靠这两张表把结果捞回来。
CREATE TABLE IF NOT EXISTS ai_batches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id     TEXT    NOT NULL UNIQUE,   -- Anthropic 侧的 msgbatch_xxx
  status       TEXT    NOT NULL DEFAULT 'in_progress', -- in_progress | ended | failed
  item_count   INTEGER NOT NULL DEFAULT 0,
  submitted_at INTEGER NOT NULL,
  ended_at     INTEGER,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS ix_ai_batches_status ON ai_batches(status, submitted_at);

CREATE TABLE IF NOT EXISTS ai_batch_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  custom_id  TEXT    NOT NULL UNIQUE,     -- evaluate-run12 / summarize-run12，用于回填时定位
  kind       TEXT    NOT NULL,            -- evaluate | summarize
  run_id     INTEGER NOT NULL REFERENCES search_runs(id) ON DELETE CASCADE,
  batch_id   TEXT,                        -- 提交后回填
  row_ids    TEXT,                        -- 提交那一刻的 results 行 id 数组，模型返回的 idx 按位置对回来
  status     TEXT    NOT NULL DEFAULT 'pending', -- pending | submitted | done | failed | skipped
  error      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ai_items_pending ON ai_batch_items(status, created_at);
CREATE INDEX IF NOT EXISTS ix_ai_items_batch   ON ai_batch_items(batch_id);
