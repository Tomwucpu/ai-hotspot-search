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
  trigger      TEXT    NOT NULL,   -- live | scheduled | manual | trending
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  status       TEXT    NOT NULL DEFAULT 'running', -- running | done | partial | failed
  stats        TEXT                                -- json：每源耗时/条数/错误
);
CREATE INDEX IF NOT EXISTS ix_runs_keyword ON search_runs(keyword_id, started_at DESC);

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
  base_score          REAL    NOT NULL DEFAULT 0,  -- 无 AI 时的规则分（M1 用它排序）
  score               REAL    NOT NULL DEFAULT 0,  -- 综合分；AI 到达后覆写
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_results_run_score  ON results(run_id, score DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_results_published  ON results(published_at DESC);
CREATE INDEX IF NOT EXISTS ix_results_source     ON results(source_id);
CREATE INDEX IF NOT EXISTS ix_results_importance ON results(importance);
CREATE INDEX IF NOT EXISTS ix_results_urlhash    ON results(url_hash);

-- ── 摘要（M2）───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS summaries (
  run_id   INTEGER PRIMARY KEY REFERENCES search_runs(id) ON DELETE CASCADE,
  overview TEXT,
  themes   TEXT,
  timeline TEXT,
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
CREATE TABLE IF NOT EXISTS llm_usage (
  date          TEXT NOT NULL,
  model         TEXT NOT NULL,
  calls         INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_estimate REAL    NOT NULL DEFAULT 0,
  PRIMARY KEY (date, model)
) WITHOUT ROWID;
