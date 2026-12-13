-- Sky First Official Partner Portal & Admin CMS Schema (Cloudflare D1)
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  org TEXT NOT NULL,
  person TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  topic TEXT NOT NULL,
  unit TEXT,
  timeline TEXT,
  note TEXT NOT NULL,
  link TEXT,
  signature_key TEXT,
  admin_notes TEXT DEFAULT '',
  public_reply TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS cms_pages (
  page_key TEXT PRIMARY KEY,
  html TEXT NOT NULL,
  embed_url TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  doc_type TEXT NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS site_kpis (
  kpi_key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  val TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS partners (
  id TEXT PRIMARY KEY,
  proposal_id TEXT,
  org TEXT NOT NULL,
  role_label TEXT NOT NULL,
  unit TEXT DEFAULT '',
  visible INTEGER DEFAULT 1,
  approved_at TEXT NOT NULL
);
