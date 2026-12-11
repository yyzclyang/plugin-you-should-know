-- 初始本地状态库表结构（8 张表）
CREATE TABLE client_globals (
  client TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE project_switches (
  root TEXT NOT NULL,
  client TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('enabled', 'disabled')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (root, client)
);

CREATE TABLE sessions (
  session_key TEXT PRIMARY KEY,
  client TEXT NOT NULL,
  root TEXT NOT NULL,
  session_id TEXT NOT NULL,
  transcript_path TEXT,
  cursor INTEGER NOT NULL DEFAULT 0,
  cursor_lines INTEGER NOT NULL DEFAULT 0,
  latest_order INTEGER NOT NULL DEFAULT 0,
  file_gen INTEGER NOT NULL DEFAULT 0,
  turn_id TEXT,
  clue TEXT,
  last_observe_order INTEGER,
  last_attempt_at INTEGER,
  seen_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_client_id ON sessions (client, session_id, seen_at DESC);

CREATE TABLE observations (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate', 'confirmed', 'shown', 'withdrawn')),
  category TEXT NOT NULL,
  subject TEXT NOT NULL,
  headline TEXT NOT NULL,
  explanation TEXT NOT NULL,
  impact TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  progress_order INTEGER NOT NULL,
  confirm_tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  shown_at INTEGER
);
CREATE INDEX idx_observations_session ON observations (session_key, created_at);
CREATE INDEX idx_observations_status ON observations (status, created_at DESC);

CREATE TABLE jobs (
  session_key TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  done_version INTEGER NOT NULL DEFAULT 0,
  file_gen INTEGER NOT NULL DEFAULT 0,
  clue TEXT,
  seen_bytes INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT NOT NULL,
  stage TEXT NOT NULL,
  protocol TEXT NOT NULL,
  model TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT,
  duration_ms INTEGER NOT NULL,
  usage_json TEXT,
  started_at INTEGER NOT NULL
);
CREATE INDEX idx_checks_started ON checks (started_at);

CREATE TABLE worker_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE diagnostics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  at INTEGER NOT NULL
);
