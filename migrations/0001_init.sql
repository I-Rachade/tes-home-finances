-- Accounts: the administrator (role 'admin') creates the members and gives each one an access level.
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  username TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0f7a55',
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  access INTEGER NOT NULL DEFAULT 0 CHECK (access IN (0,1,2)),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX users_username ON users(username);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Failed sign-in counter per network address, against password guessing.
CREATE TABLE login_limits (key TEXT PRIMARY KEY NOT NULL, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income')),
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX categories_name ON categories(kind, name COLLATE NOCASE);
INSERT INTO categories(name, kind, created_at) VALUES
  ('Matériel solaire','expense','2026-12-03T00:00:00.000Z'),
  ('Transport','expense','2026-12-03T00:00:00.000Z'),
  ('Salaires','expense','2026-12-03T00:00:00.000Z'),
  ('Loyer','expense','2026-12-03T00:00:00.000Z'),
  ('Marketing','expense','2026-12-03T00:00:00.000Z'),
  ('Vente de packs','income','2026-12-03T00:00:00.000Z'),
  ('Installation','income','2026-12-03T00:00:00.000Z'),
  ('Investisseurs','income','2026-12-03T00:00:00.000Z');

-- Customers and their quotes (devis). What a customer owes on a quote is its amount minus the income entries linked to it.
CREATE TABLE clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX clients_name ON clients(name COLLATE NOCASE);

CREATE TABLE quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  reference TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL CHECK (amount > 0),
  date TEXT NOT NULL,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','cancelled')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX quotes_reference ON quotes(reference COLLATE NOCASE);
CREATE INDEX quotes_client ON quotes(client_id);

-- Amounts are whole FCFA. An entry is never erased: deleted_at hides it (corrections come in step 2).
-- box_user_id is the cash box the money went into or came out of: a person's own box, or NULL for the general box.
CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income')),
  date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  category_id INTEGER NOT NULL REFERENCES categories(id),
  project TEXT NOT NULL DEFAULT '',
  payment TEXT NOT NULL,
  box_user_id INTEGER REFERENCES users(id),
  quote_id INTEGER REFERENCES quotes(id),
  label TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  receipt_id TEXT,
  receipt_name TEXT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX entries_date ON entries(date, id);
CREATE INDEX entries_user ON entries(user_id, id);
CREATE INDEX entries_box ON entries(box_user_id);
CREATE INDEX entries_quote ON entries(quote_id);

-- Money handed from one box to another, e.g. a member depositing their collections into the general box.
-- from/to NULL is the general box. The receiver confirms (or refuses) the transfer; until then it is pending:
-- it has left the sender's box but is not yet counted in the receiver's.
CREATE TABLE transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  from_user_id INTEGER REFERENCES users(id),
  to_user_id INTEGER REFERENCES users(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  date TEXT NOT NULL,
  payment TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','refused')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  CHECK (from_user_id IS NOT to_user_id)
);
CREATE INDEX transfers_from ON transfers(from_user_id, status);
CREATE INDEX transfers_to ON transfers(to_user_id, status);
