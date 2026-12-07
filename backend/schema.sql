-- =====================================================================
-- HEART United Foundation · database (Cloudflare D1, which is SQLite)
--
-- Plain-English summary
--   * A DONOR is a person who gives.
--   * A DONATION is one payment (one card charge, one Zelle, one check).
--   * A GIFT LINE is one part of that payment going to one fund.
--     A normal gift has 1 line. A split gift ($25 General, $25 Sadaqah,
--     $25 Zakat, $25 Education) has 4 lines. The receipt lists every line.
--   * Money is stored in CENTS (whole numbers) so totals never drift.
--   * People we help (beneficiaries) live in a SEPARATE database, never here.
-- =====================================================================


-- ---------------------------------------------------------------------
-- FUNDS: where money can go. Zakat is its own fund and is never mixed.
-- ---------------------------------------------------------------------
CREATE TABLE funds (
  id          TEXT PRIMARY KEY,               -- 'general', 'zakat', 'education', ...
  name        TEXT NOT NULL,                  -- shown to donors
  zakat_only  INTEGER NOT NULL DEFAULT 0,     -- 1 = only Zakat money may enter
  active      INTEGER NOT NULL DEFAULT 1
);

INSERT INTO funds (id, name, zakat_only) VALUES
  ('general',   'Where it''s needed most', 0),
  ('zakat',     'Zakat fund',              1),
  ('education', 'Education',               0),
  ('medical',   'Medical',                 0),
  ('needy',     'Poor & needy families',   0),
  ('orphans',   'Widows & orphans',        0),
  ('women',     'Women''s skills',          0);


-- ---------------------------------------------------------------------
-- DONORS: contact details only. Card numbers are NEVER stored.
-- ---------------------------------------------------------------------
CREATE TABLE donors (
  id          TEXT PRIMARY KEY,               -- our own id, e.g. 'dnr_8f2k...'
  email       TEXT NOT NULL UNIQUE,
  first_name  TEXT,
  last_name   TEXT,
  address     TEXT,                           -- optional, for year-end statements
  anonymous   INTEGER NOT NULL DEFAULT 0,     -- 1 = never show name publicly
  email_optin INTEGER NOT NULL DEFAULT 0,     -- 1 = agreed to updates (separate from receipts)
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);


-- ---------------------------------------------------------------------
-- RECURRING GIFTS: a weekly or monthly gift keeps the same split every time.
-- A weekly gift repeats every 7 days, or every Thursday/Friday if the donor chose that day.
-- ---------------------------------------------------------------------
CREATE TABLE recurring_gifts (
  id               TEXT PRIMARY KEY,          -- 'rec_...'
  donor_id         TEXT NOT NULL REFERENCES donors(id),
  provider_sub_id  TEXT UNIQUE,               -- Stripe subscription id
  frequency        TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly')),
  weekday          TEXT CHECK (weekday IN ('thu', 'fri')),   -- only when the donor chose Thursday or Friday
  lines_json       TEXT NOT NULL,             -- the split, e.g. [{"type":"zakat","fund":"zakat","cents":2500}]
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled'))
);


-- ---------------------------------------------------------------------
-- DONATIONS: one row per payment.
-- status goes 'pending' -> 'succeeded' ONLY when the payment company
-- confirms it (Stripe/PayPal webhook) or two staff approve a Zelle/check.
-- ---------------------------------------------------------------------
CREATE TABLE donations (
  id            TEXT PRIMARY KEY,             -- 'don_...'
  donor_id      TEXT NOT NULL REFERENCES donors(id),
  total_cents   INTEGER NOT NULL CHECK (total_cents >= 100),   -- at least $1
  fee_cents     INTEGER NOT NULL DEFAULT 0,   -- card-fee cover the donor chose to add
  frequency     TEXT NOT NULL CHECK (frequency IN ('once', 'weekly', 'monthly')),
  channel       TEXT NOT NULL CHECK (channel IN ('stripe', 'paypal', 'zelle', 'check', 'cash')),
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'succeeded', 'failed', 'refunded')),
  provider_ref  TEXT UNIQUE,                  -- Stripe/PayPal id or bank reference; blocks duplicates
  need_id       TEXT,                         -- set when given from a "Fund a need" page
  tribute       TEXT,                         -- "in honor of / in memory of", optional
  recurring_id  TEXT REFERENCES recurring_gifts(id),   -- set for each payment of a weekly or monthly gift
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_at  TEXT
);


-- ---------------------------------------------------------------------
-- GIFT LINES: how one donation is divided. This is what makes split
-- gifts work. The lines of a donation always add up to its total
-- (minus the optional fee cover).
-- ---------------------------------------------------------------------
CREATE TABLE gift_lines (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  donation_id   TEXT NOT NULL REFERENCES donations(id),
  gift_type     TEXT NOT NULL CHECK (gift_type IN ('general', 'sadaqah', 'zakat')),
  fund_id       TEXT NOT NULL REFERENCES funds(id),
  amount_cents  INTEGER NOT NULL CHECK (amount_cents >= 100),
  -- Zakat money may only go to the Zakat fund, and the Zakat fund only takes Zakat.
  CHECK ((gift_type = 'zakat') = (fund_id = 'zakat'))
);
CREATE INDEX gift_lines_by_fund ON gift_lines(fund_id);


-- ---------------------------------------------------------------------
-- WEBHOOK EVENTS: every message from Stripe/PayPal is saved once.
-- If the same message arrives twice, the second one is ignored.
-- ---------------------------------------------------------------------
CREATE TABLE webhook_events (
  id           TEXT PRIMARY KEY,              -- the provider's event id
  provider     TEXT NOT NULL,
  received_at  TEXT NOT NULL DEFAULT (datetime('now'))
);


-- ---------------------------------------------------------------------
-- RECEIPTS: one per succeeded donation, numbered in order.
-- ---------------------------------------------------------------------
CREATE TABLE receipts (
  number       INTEGER PRIMARY KEY AUTOINCREMENT,   -- HEART-000123
  donation_id  TEXT NOT NULL UNIQUE REFERENCES donations(id),
  sent_at      TEXT
);


-- ---------------------------------------------------------------------
-- VIDEOS: record once, publish everywhere.
-- One row per video. The same 30-second vertical file is posted to
-- YouTube (Shorts), Instagram (Reels) and Facebook (Reels); the website
-- shows the YouTube copy, loaded only when someone taps play.
-- ---------------------------------------------------------------------
CREATE TABLE videos (
  id             TEXT PRIMARY KEY,            -- 'vid_...'
  title          TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('real_story', 'founders', 'volunteer', 'ai_explainer')),
  consent_ok     INTEGER NOT NULL DEFAULT 0,  -- 1 = signed consent on file (required for real people)
  master_file    TEXT,                        -- original file in R2 storage (our own copy)
  youtube_id     TEXT,
  instagram_url  TEXT,
  facebook_url   TEXT,
  captions_file  TEXT,                        -- captions are required before publishing
  need_id        TEXT,                        -- optional link to a "Fund a need" page
  published      INTEGER NOT NULL DEFAULT 0
);


-- ---------------------------------------------------------------------
-- Handy report: how much each fund received (succeeded gifts only).
-- ---------------------------------------------------------------------
CREATE VIEW fund_totals AS
SELECT l.fund_id,
       SUM(l.amount_cents) / 100.0 AS total_usd,
       COUNT(DISTINCT d.id)        AS donations
FROM gift_lines l
JOIN donations d ON d.id = l.donation_id
WHERE d.status = 'succeeded'
GROUP BY l.fund_id;
