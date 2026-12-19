-- ChannelScope — Cloudflare D1 (SQLite) schema
-- Day 2-4: database + Telegram bot + Media Kit + USDT deposit ledger + Pro subscriptions.
--
-- Rules enforced here:
--   * Only BSC mainnet (chainId = 56) and the official BSC USDT contract are accepted in the ledger.
--   * Token amounts are uint256 decimal strings (TEXT), never REAL/INTEGER/float.
--   * A deposit is uniquely identified by (chain_id, tx_hash, log_index), not tx_hash alone.
--   * Each Telegram user gets one permanent, unique HD-derived deposit address/index.
--   * No channel message content is stored: only metrics and text flags.

-- ---------------------------------------------------------------------------
-- Channels & scraped snapshots
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE
    CHECK (username = lower(username) AND length(username) BETWEEN 5 AND 32),
  title TEXT,
  -- Automated opt-out: when set, public Media Kit pages must refuse to render this channel.
  opted_out_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 't.me/s'
    CHECK (source IN ('t.me/s', 'api', 'manual')),
  title TEXT NOT NULL,
  subscribers INTEGER CHECK (subscribers IS NULL OR subscribers >= 0),
  subscribers_raw TEXT,
  posts_count INTEGER NOT NULL CHECK (posts_count >= 0),
  views_covered INTEGER NOT NULL CHECK (views_covered >= 0),
  gate_verdict TEXT CHECK (gate_verdict IS NULL OR gate_verdict IN ('PASS', 'FAIL')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (run_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_snapshots_channel_captured
  ON snapshots (channel_id, captured_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL,
  telegram_message_id INTEGER CHECK (telegram_message_id IS NULL OR telegram_message_id >= 0),
  posted_at TEXT,
  views INTEGER CHECK (views IS NULL OR views >= 0),
  views_raw TEXT,
  text_length INTEGER NOT NULL DEFAULT 0 CHECK (text_length >= 0),
  has_text INTEGER NOT NULL DEFAULT 0 CHECK (has_text IN (0, 1)),
  has_arabic INTEGER NOT NULL DEFAULT 0 CHECK (has_arabic IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (snapshot_id, post_id)
);

CREATE INDEX IF NOT EXISTS idx_posts_snapshot_posted
  ON posts (snapshot_id, posted_at DESC);

-- ---------------------------------------------------------------------------
-- Users, permanent deposit addresses, ledger, subscriptions, exceptions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_user_id INTEGER NOT NULL UNIQUE CHECK (telegram_user_id > 0),
  username TEXT,
  first_name TEXT,
  language_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS deposit_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- One permanent address per user, ever. Never reuse an index for another user.
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  chain_id INTEGER NOT NULL DEFAULT 56 CHECK (chain_id = 56),
  address TEXT NOT NULL UNIQUE
    CHECK (length(address) = 42 AND substr(address, 1, 2) = '0x'),
  derivation_index INTEGER NOT NULL UNIQUE CHECK (derivation_index >= 0),
  derivation_path TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_deposit_addresses_address_lower
  ON deposit_addresses (lower(address));

CREATE TABLE IF NOT EXISTS deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL DEFAULT 56 CHECK (chain_id = 56),
  tx_hash TEXT NOT NULL
    CHECK (
      length(tx_hash) = 66
      AND tx_hash = lower(tx_hash)
      AND substr(tx_hash, 1, 2) = '0x'
      AND substr(tx_hash, 3) NOT GLOB '*[^0-9a-f]*'
    ),
  log_index INTEGER NOT NULL CHECK (log_index >= 0),
  -- Official BSC USDT (Binance-Peg BSC-USD) only.
  contract_address TEXT NOT NULL
    CHECK (lower(contract_address) = '0x55d398326f99059ff775485246999027b3197955'),
  from_address TEXT NOT NULL CHECK (length(from_address) = 42),
  to_address TEXT NOT NULL CHECK (length(to_address) = 42),
  deposit_address_id INTEGER REFERENCES deposit_addresses(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- uint256 as base-10 decimal string. Never REAL, never floating point.
  amount_raw TEXT NOT NULL
    CHECK (length(amount_raw) > 0 AND amount_raw NOT GLOB '*[^0-9]*'),
  block_number INTEGER CHECK (block_number IS NULL OR block_number >= 0),
  block_hash TEXT,
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  finalized INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  credited_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Re-inserting the same Transfer event is idempotent; one tx may contain several Transfer logs.
  UNIQUE (chain_id, tx_hash, log_index)
);

CREATE INDEX IF NOT EXISTS idx_deposits_user_created
  ON deposits (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_deposits_to_address_finalized
  ON deposits (to_address, finalized, created_at DESC);

-- Wrong network, wrong token, wrong amount, or orphan transfers are never auto-credited;
-- they are recorded here for the weekly human review.
CREATE TABLE IF NOT EXISTS payment_exceptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER,
  tx_hash TEXT,
  log_index INTEGER,
  from_address TEXT,
  to_address TEXT,
  contract_address TEXT,
  amount_raw TEXT,
  reason TEXT NOT NULL,
  details_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'dismissed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  reviewed_at TEXT,
  review_note TEXT,
  UNIQUE (chain_id, tx_hash, log_index, reason)
);

CREATE INDEX IF NOT EXISTS idx_payment_exceptions_status_created
  ON payment_exceptions (status, created_at DESC);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('pro')),
  status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'cancelled')),
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  source_deposit_id INTEGER REFERENCES deposits(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (expires_at > started_at)
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_status_expires
  ON subscriptions (user_id, status, expires_at DESC);

-- At most one active Pro subscription per user. Extensions update this row; a lapsed
-- subscription is marked expired before a new period is inserted.
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_one_active
  ON subscriptions (user_id, plan) WHERE status = 'active';

-- ---------------------------------------------------------------------------
-- Day 4: USDT ledger, balances, monitor cursor, Pro channel links, reminders
-- ---------------------------------------------------------------------------

-- Cached spendable USDT balance per user (uint256 decimal string, updated only by BigInt CAS).
CREATE TABLE IF NOT EXISTS account_balances (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_raw TEXT NOT NULL DEFAULT '0'
    CHECK (length(balance_raw) > 0 AND balance_raw NOT GLOB '*[^0-9]*'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Append-only ledger. Each entry has a unique idempotency key so replays never double-credit.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('deposit', 'subscription', 'adjustment')),
  direction TEXT NOT NULL CHECK (direction IN ('credit', 'debit')),
  amount_raw TEXT NOT NULL
    CHECK (length(amount_raw) > 0 AND amount_raw NOT GLOB '*[^0-9]*' AND amount_raw != '0'),
  balance_after_raw TEXT NOT NULL
    CHECK (length(balance_after_raw) > 0 AND balance_after_raw NOT GLOB '*[^0-9]*'),
  deposit_id INTEGER REFERENCES deposits(id) ON DELETE SET NULL,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  memo TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_user_created
  ON ledger_entries (user_id, created_at DESC, id DESC);

-- Dedupes automated reminders per subscription and expiry period.
CREATE TABLE IF NOT EXISTS subscription_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('expiry_2d')),
  period_end TEXT NOT NULL,
  sent_at TEXT NOT NULL
    DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (subscription_id, kind, period_end)
);

-- Links a channel Media Kit to a user. The public page is watermark-free while any
-- linked user has an active Pro subscription.
CREATE TABLE IF NOT EXISTS channel_links (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  linked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (channel_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_links_user
  ON channel_links (user_id);

-- Small key/value state for the deposit monitor (e.g. last finalized block scanned).
CREATE TABLE IF NOT EXISTS monitor_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- Day 6: 10-day dual validation (advertisers + channel monetization)
-- Collects real demand signals without payments, custody, or message content.
-- ---------------------------------------------------------------------------

-- One active bot conversation per Telegram user (deleted on completion/cancel).
CREATE TABLE IF NOT EXISTS validation_sessions (
  telegram_user_id INTEGER PRIMARY KEY CHECK (telegram_user_id > 0),
  flow TEXT NOT NULL CHECK (flow IN ('ads', 'monetize', 'claim')),
  step TEXT NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '{}',
  source TEXT,
  channel_username TEXT,
  verification_code TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS validation_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_type TEXT NOT NULL CHECK (lead_type IN ('advertiser', 'owner', 'claim')),
  telegram_user_id INTEGER NOT NULL CHECK (telegram_user_id > 0),
  telegram_username TEXT,
  channel_username TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'qualified', 'pending', 'verified', 'rejected')),
  answers_json TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_validation_leads_type_status_created
  ON validation_leads (lead_type, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_validation_leads_user_created
  ON validation_leads (telegram_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS validation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_name TEXT NOT NULL
    CHECK (event_name IN (
      'ads_view',
      'monetize_view',
      'cta_click',
      'bot_start',
      'flow_started',
      'lead_completed',
      'claim_code_issued',
      'claim_verified'
    )),
  page TEXT,
  source TEXT,
  telegram_user_id INTEGER,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_validation_events_name_created
  ON validation_events (event_name, created_at DESC);
