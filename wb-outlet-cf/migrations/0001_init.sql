-- Склад уценки: схема базы (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS sellers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id         INTEGER NOT NULL UNIQUE,
  tg_username   TEXT,
  name          TEXT,
  city          TEXT,
  phone         TEXT,
  -- персональный токен для XML-ссылки Авито-фида
  feed_token    TEXT NOT NULL UNIQUE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS listings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id     INTEGER NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'Прочее',
  -- излишки | невыкуп | брак | уценка | пожар
  condition     TEXT NOT NULL DEFAULT 'излишки',
  price         INTEGER NOT NULL,
  old_price     INTEGER,
  quantity      INTEGER NOT NULL DEFAULT 1,
  city          TEXT,
  -- JSON-массив file_id фотографий из Telegram
  photos        TEXT NOT NULL DEFAULT '[]',
  is_paid       INTEGER NOT NULL DEFAULT 0,
  is_active     INTEGER NOT NULL DEFAULT 0,
  boost_until   TEXT,
  published_at  TEXT,
  expires_at    TEXT,
  views         INTEGER NOT NULL DEFAULT 0,
  contacts      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_listings_public
  ON listings (is_active, is_paid, expires_at);
CREATE INDEX IF NOT EXISTS idx_listings_seller ON listings (seller_id);
CREATE INDEX IF NOT EXISTS idx_listings_city ON listings (city);
CREATE INDEX IF NOT EXISTS idx_listings_category ON listings (category);

CREATE TABLE IF NOT EXISTS payments (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id          INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  seller_id           INTEGER NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  -- publish (249₽, размещение на 48ч) | boost (149₽, поднятие в топ)
  kind                TEXT NOT NULL,
  amount              INTEGER NOT NULL,
  provider            TEXT NOT NULL DEFAULT 'yookassa',
  provider_payment_id TEXT,
  -- pending | succeeded | canceled | stub
  status              TEXT NOT NULL DEFAULT 'pending',
  confirmation_url    TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at             TEXT
);

CREATE INDEX IF NOT EXISTS idx_payments_listing ON payments (listing_id);
CREATE INDEX IF NOT EXISTS idx_payments_provider
  ON payments (provider_payment_id);
