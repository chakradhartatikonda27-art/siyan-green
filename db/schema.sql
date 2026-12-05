PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS nurseries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  scale TEXT NOT NULL,
  art_type TEXT NOT NULL DEFAULT 'leafy',
  revenue_month REAL NOT NULL DEFAULT 0,
  employees_count INTEGER NOT NULL DEFAULT 0,
  hours TEXT NOT NULL DEFAULT '8 am – 6 pm',
  manager_name TEXT NOT NULL DEFAULT '',
  share REAL NOT NULL DEFAULT 0.1,
  health_pct INTEGER NOT NULL DEFAULT 96
);

CREATE TABLE IF NOT EXISTS plants (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  sci TEXT NOT NULL DEFAULT '',
  te TEXT NOT NULL DEFAULT '',
  cat TEXT NOT NULL,
  sub TEXT NOT NULL,
  ty TEXT NOT NULL,
  col TEXT,
  price REAL NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0,
  res INTEGER NOT NULL DEFAULT 0,
  min_stock INTEGER NOT NULL DEFAULT 0,
  sun TEXT NOT NULL DEFAULT 'Partial',
  wat TEXT NOT NULL DEFAULT 'Medium',
  height TEXT NOT NULL DEFAULT '—',
  pot TEXT NOT NULL DEFAULT '—',
  trk TEXT NOT NULL DEFAULT 'Batch',
  code TEXT NOT NULL UNIQUE,
  loc TEXT NOT NULL DEFAULT 'KDM-Z1-B1-R01',
  img TEXT
);

CREATE TABLE IF NOT EXISTS plant_nursery_stock (
  plant_id INTEGER NOT NULL,
  nursery_id INTEGER NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0,
  res INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plant_id, nursery_id),
  FOREIGN KEY (plant_id) REFERENCES plants(id) ON DELETE CASCADE,
  FOREIGN KEY (nursery_id) REFERENCES nurseries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS stock_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plant_id INTEGER NOT NULL,
  when_label TEXT NOT NULL,
  entry_type TEXT NOT NULL,
  qty INTEGER NOT NULL,
  by_user TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (plant_id) REFERENCES plants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  ctype TEXT NOT NULL,
  location TEXT NOT NULL,
  ltv TEXT NOT NULL DEFAULT '₹0',
  outstanding TEXT NOT NULL DEFAULT '—',
  status TEXT NOT NULL DEFAULT 'Active',
  credit_limit TEXT NOT NULL DEFAULT '₹5.0 L',
  terms TEXT NOT NULL DEFAULT '50% advance'
);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  detail TEXT NOT NULL,
  src TEXT NOT NULL,
  val REAL NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'New',
  followup TEXT NOT NULL DEFAULT 'Today',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS quotations (
  id TEXT PRIMARY KEY,
  customer TEXT NOT NULL,
  dt TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Draft',
  disc REAL NOT NULL DEFAULT 0,
  transport REAL NOT NULL DEFAULT 0,
  loading REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS quotation_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quotation_id TEXT NOT NULL,
  plant_id INTEGER NOT NULL,
  qty INTEGER NOT NULL,
  rate REAL NOT NULL,
  FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE CASCADE,
  FOREIGN KEY (plant_id) REFERENCES plants(id)
);

CREATE TABLE IF NOT EXISTS care_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_type TEXT NOT NULL,
  title TEXT NOT NULL,
  zone TEXT NOT NULL,
  worker TEXT NOT NULL,
  due TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS nursery_zones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nursery_id INTEGER NOT NULL,
  zone_key TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  descr TEXT NOT NULL,
  plants_count INTEGER NOT NULL DEFAULT 0,
  capacity INTEGER NOT NULL DEFAULT 1000,
  health_pct INTEGER NOT NULL DEFAULT 96,
  tasks_count INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (nursery_id) REFERENCES nurseries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS invoices (
  invoice_no TEXT PRIMARY KEY,
  customer TEXT NOT NULL,
  pay_method TEXT NOT NULL,
  disc_pct REAL NOT NULL DEFAULT 0,
  subtotal REAL NOT NULL,
  offer_savings REAL NOT NULL DEFAULT 0,
  discount_amt REAL NOT NULL DEFAULT 0,
  tax_amt REAL NOT NULL,
  total REAL NOT NULL,
  nursery_id INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'Divya (POS)',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_no TEXT NOT NULL,
  plant_id INTEGER NOT NULL,
  plant_name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price REAL NOT NULL,
  FOREIGN KEY (invoice_no) REFERENCES invoices(invoice_no) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS social_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day_idx INTEGER NOT NULL,
  time_label TEXT NOT NULL,
  platforms_json TEXT NOT NULL,
  plant_id INTEGER NOT NULL,
  post_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Scheduled',
  caption TEXT
);

CREATE TABLE IF NOT EXISTS whatsapp_campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  audience TEXT NOT NULL,
  messages_count TEXT NOT NULL,
  delivered TEXT NOT NULL,
  read_count TEXT NOT NULL,
  replies TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Completed',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS lead_forms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  channel TEXT NOT NULL,
  leads_count TEXT NOT NULL DEFAULT '0',
  status TEXT NOT NULL DEFAULT 'Active'
);

CREATE TABLE IF NOT EXISTS module_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  module_key TEXT NOT NULL,
  row_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS record_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  module_key TEXT NOT NULL,
  record_ref TEXT NOT NULL,
  action_label TEXT NOT NULL,
  actor TEXT NOT NULL,
  when_label TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS worker_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  worker_name TEXT NOT NULL,
  action_type TEXT NOT NULL,
  zone_name TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  plant_code TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS day_closings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nursery_id INTEGER NOT NULL,
  closed_by TEXT NOT NULL,
  expected_cash REAL NOT NULL,
  counted_cash REAL NOT NULL,
  upi_total REAL NOT NULL,
  card_total REAL NOT NULL,
  credit_total REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_meta (
  meta_key TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mobile TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  nursery_id INTEGER NOT NULL DEFAULT 0,
  pin_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  nursery_id INTEGER NOT NULL DEFAULT 0,
  is_demo INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS auth_otps (
  mobile TEXT PRIMARY KEY,
  otp_code TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  template_name TEXT NOT NULL,
  body TEXT NOT NULL,
  ref_code TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Queued',
  external_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS backups_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'System',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
