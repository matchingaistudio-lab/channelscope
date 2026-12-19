import assert from "node:assert/strict";
import test from "node:test";
import { createTestDatabase } from "./helpers/sqlite-d1.ts";

const USDT = "0x55d398326f99059fF775485246999027B3197955";
const TX_A = `0x${"a".repeat(64)}`;
const TX_B = `0x${"b".repeat(64)}`;
const ADDR_A = "0x4706cC43154d3E8316EB910d010113ea45FE03A1";
const ADDR_B = "0x2e73989BfEF41d266F218D0032a10b8bA7d3a42B";
const ADDR_C = "0x92EF2192E067bd272d283858cDb6986406AbB164";
const SENDER = `0x${"1".repeat(40)}`;

function nowIso(): string {
  return "2026-12-15T14:00:00.000Z";
}

async function insertUser(db: ReturnType<typeof createTestDatabase>, telegramId: number): Promise<number> {
  await db
    .prepare("INSERT INTO users (telegram_user_id, username, first_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .bind(telegramId, `user${telegramId}`, "Tester", nowIso(), nowIso())
    .run();
  const row = await db
    .prepare("SELECT id FROM users WHERE telegram_user_id = ?")
    .bind(telegramId)
    .first<{ id: number }>();
  assert.ok(row);
  return Number(row.id);
}

async function insertChannel(db: ReturnType<typeof createTestDatabase>, username = "chantech"): Promise<number> {
  await db
    .prepare("INSERT INTO channels (username, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .bind(username, "قناة تجريبية", nowIso(), nowIso())
    .run();
  const row = await db.prepare("SELECT id FROM channels WHERE username = ?").bind(username).first<{ id: number }>();
  assert.ok(row);
  return Number(row.id);
}

function insertDeposit(
  db: ReturnType<typeof createTestDatabase>,
  overrides: Partial<{
    chainId: number;
    txHash: string;
    logIndex: number;
    contract: string;
    from: string;
    to: string;
    amountRaw: string;
    userId: number | null;
    depositAddressId: number | null;
  }> = {},
) {
  const value = {
    chainId: 56,
    txHash: TX_A,
    logIndex: 0,
    contract: USDT,
    from: SENDER,
    to: ADDR_A,
    amountRaw: "11000000000000000000",
    userId: null as number | null,
    depositAddressId: null as number | null,
    ...overrides,
  };
  return db
    .prepare(
      `INSERT INTO deposits
        (chain_id, tx_hash, log_index, contract_address, from_address, to_address, deposit_address_id, user_id, amount_raw, block_number, block_hash, confirmations, finalized, credited_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      value.chainId,
      value.txHash,
      value.logIndex,
      value.contract,
      value.from,
      value.to,
      value.depositAddressId,
      value.userId,
      value.amountRaw,
      139499986,
      `0x${"c".repeat(64)}`,
      15,
      1,
      nowIso(),
    )
    .run();
}

test("schema.sql creates all required D1 tables", async () => {
  const db = createTestDatabase();
  try {
    const rows = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all<{ name: string }>();

    assert.deepEqual(
      rows.results.map((row) => row.name),
      [
        "account_balances",
        "channel_links",
        "channels",
        "deposit_addresses",
        "deposits",
        "ledger_entries",
        "monitor_state",
        "payment_exceptions",
        "posts",
        "snapshots",
        "subscription_reminders",
        "subscriptions",
        "users",
        "validation_events",
        "validation_leads",
        "validation_sessions",
      ],
    );
  } finally {
    db.close();
  }
});

test("channels/snapshots/posts store metrics and cascade cleanly without message content", async () => {
  const db = createTestDatabase();
  try {
    const channelId = await insertChannel(db, "chantech");

    await assert.rejects(
      db
        .prepare("INSERT INTO channels (username, title) VALUES (?, ?)")
        .bind("UPPERNAME", "bad")
        .run(),
      /CHECK constraint failed/,
    );

    await db
      .prepare(
        `INSERT INTO snapshots
          (channel_id, run_id, captured_at, source, title, subscribers, subscribers_raw, posts_count, views_covered, gate_verdict)
         VALUES (?, ?, ?, 't.me/s', ?, ?, ?, ?, ?, 'PASS')`,
      )
      .bind(channelId, "run-1", nowIso(), "قناة تجريبية", 12400, "12.4K", 2, 1)
      .run();

    const snapshot = await db
      .prepare("SELECT id FROM snapshots WHERE run_id = ? AND channel_id = ?")
      .bind("run-1", channelId)
      .first<{ id: number }>();
    assert.ok(snapshot);

    await assert.rejects(
      db
        .prepare(
          `INSERT INTO snapshots
            (channel_id, run_id, captured_at, source, title, posts_count, views_covered)
           VALUES (?, 'run-1', ?, 't.me/s', 'dup', 0, 0)`,
        )
        .bind(channelId, nowIso())
        .run(),
      /UNIQUE constraint failed/,
    );

    await db
      .prepare(
        `INSERT INTO posts
          (snapshot_id, channel_id, post_id, telegram_message_id, posted_at, views, views_raw, text_length, has_text, has_arabic)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(Number(snapshot.id), channelId, "chantech/101", 101, "2026-12-15T10:00:00+00:00", 1200, "1.2K", 42, 1, 1)
      .run();

    const postJoin = await db
      .prepare(
        `SELECT p.post_id, p.views, p.has_arabic, s.subscribers, c.username
         FROM posts p
         JOIN snapshots s ON s.id = p.snapshot_id
         JOIN channels c ON c.id = p.channel_id`,
      )
      .all<{ post_id: string; views: number; has_arabic: number; subscribers: number; username: string }>();

    assert.equal(postJoin.results.length, 1);
    assert.deepEqual(postJoin.results[0], {
      post_id: "chantech/101",
      views: 1200,
      has_arabic: 1,
      subscribers: 12400,
      username: "chantech",
    });

    const columns = await db.prepare("PRAGMA table_info(posts)").all<{ name: string }>();
    assert.ok(!columns.results.some((column) => column.name === "text" || column.name === "content"));
  } finally {
    db.close();
  }
});

test("deposit_addresses keeps one permanent unique address/index per user on chainId 56", async () => {
  const db = createTestDatabase();
  try {
    const userId1 = await insertUser(db, 1001);
    const userId2 = await insertUser(db, 1002);
    const userId3 = await insertUser(db, 1003);

    await db
      .prepare(
        `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path, created_at)
         VALUES (?, 56, ?, 0, ?, ?)`,
      )
      .bind(userId1, ADDR_A, "m/44'/60'/0'/0/0", nowIso())
      .run();
    await db
      .prepare(
        `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path, created_at)
         VALUES (?, 56, ?, 1, ?, ?)`,
      )
      .bind(userId2, ADDR_B, "m/44'/60'/0'/0/1", nowIso())
      .run();

    // Same user cannot get a second address.
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path)
           VALUES (?, 56, ?, 2, ?)`,
        )
        .bind(userId1, ADDR_C, "m/44'/60'/0'/0/2")
        .run(),
      /UNIQUE constraint failed: deposit_addresses.user_id/,
    );

    // Same derivation index cannot be reused by another user.
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path)
           VALUES (?, 56, ?, 1, ?)`,
        )
        .bind(userId3, ADDR_C, "m/44'/60'/0'/0/1")
        .run(),
      /UNIQUE constraint failed: deposit_addresses.derivation_index/,
    );

    // Same address cannot be reused by another user.
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path)
           VALUES (?, 56, ?, 3, ?)`,
        )
        .bind(userId3, ADDR_A, "m/44'/60'/0'/0/3")
        .run(),
      /UNIQUE constraint failed: deposit_addresses.address/,
    );

    // Only BSC mainnet (56) is accepted in the MVP.
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path)
           VALUES (?, 97, ?, 3, ?)`,
        )
        .bind(userId3, ADDR_C, "m/44'/60'/0'/0/3")
        .run(),
      /CHECK constraint failed/,
    );

    const rows = await db
      .prepare("SELECT user_id, chain_id, address, derivation_index FROM deposit_addresses ORDER BY derivation_index")
      .all<{ user_id: number; chain_id: number; address: string; derivation_index: number }>();
    assert.equal(rows.results.length, 2);
    assert.deepEqual(rows.results[0], {
      user_id: userId1,
      chain_id: 56,
      address: ADDR_A,
      derivation_index: 0,
    });
  } finally {
    db.close();
  }
});

test("deposits enforces (chain_id, tx_hash, log_index) uniqueness, USDT contract and uint256 TEXT amounts", async () => {
  const db = createTestDatabase();
  try {
    const userId = await insertUser(db, 2001);
    const amountRaw = "11000000000000000000"; // 11 USDT * 10^18, kept as exact TEXT

    await insertDeposit(db, { txHash: TX_A, logIndex: 0, amountRaw });

    const stored = await db
      .prepare("SELECT amount_raw, typeof(amount_raw) AS storage_type FROM deposits WHERE tx_hash = ? AND log_index = 0")
      .bind(TX_A)
      .first<{ amount_raw: string; storage_type: string }>();
    assert.ok(stored);
    assert.equal(stored.storage_type, "text");
    assert.equal(stored.amount_raw, amountRaw);
    assert.equal(BigInt(stored.amount_raw), 11_000_000_000_000_000_000n);

    // Duplicate Transfer log (same chain, tx hash, log index) is rejected.
    await assert.rejects(insertDeposit(db, { txHash: TX_A, logIndex: 0 }), /UNIQUE constraint failed/);

    // Same tx hash with another log_index is a distinct Transfer event and is accepted.
    await insertDeposit(db, { txHash: TX_A, logIndex: 1, amountRaw: "1000000000000000000" });
    await insertDeposit(db, { txHash: TX_B, logIndex: 0, amountRaw: "10000000000000000000" });

    // Wrong token contract (even with same symbol) is rejected by the ledger schema.
    await assert.rejects(
      insertDeposit(db, { txHash: TX_B, logIndex: 1, contract: `0x${"9".repeat(40)}` }),
      /CHECK constraint failed/,
    );

    // Wrong network is rejected.
    await assert.rejects(insertDeposit(db, { txHash: TX_B, logIndex: 2, chainId: 97 }), /CHECK constraint failed/);

    // Non-integer / decimal amounts cannot enter the uint256 TEXT ledger.
    for (const badAmount of ["10.5", "11,0", "1e18", "", " 11"]) {
      await assert.rejects(
        insertDeposit(db, { txHash: TX_B, logIndex: 3, amountRaw: badAmount }),
        /CHECK constraint failed/,
      );
    }

    // Uppercase tx hash is normalized/rejected by check constraint.
    await assert.rejects(
      insertDeposit(db, { txHash: `0x${"A".repeat(64)}`, logIndex: 4 }),
      /CHECK constraint failed/,
    );

    const count = await db
      .prepare("SELECT COUNT(*) AS count FROM deposits")
      .first<{ count: number }>();
    assert.equal(Number(count?.count), 3);

    const insertWrongContract = await db
      .prepare("SELECT COUNT(*) AS count FROM deposits WHERE user_id = ?")
      .bind(userId)
      .first<{ count: number }>();
    assert.equal(Number(insertWrongContract?.count), 0);
  } finally {
    db.close();
  }
});

test("subscriptions and payment_exceptions store plans and weekly review cases safely", async () => {
  const db = createTestDatabase();
  try {
    const userId = await insertUser(db, 3001);

    await db
      .prepare(
        `INSERT INTO subscriptions (user_id, plan, status, started_at, expires_at)
         VALUES (?, 'pro', 'active', ?, ?)`,
      )
      .bind(userId, "2026-12-15T00:00:00.000Z", "2027-01-15T00:00:00.000Z")
      .run();

    await assert.rejects(
      db
        .prepare(
          `INSERT INTO subscriptions (user_id, plan, status, started_at, expires_at)
           VALUES (?, 'pro', 'active', ?, ?)`,
        )
        .bind(userId, "2026-12-15T00:00:00.000Z", "2026-12-01T00:00:00.000Z")
        .run(),
      /CHECK constraint failed/,
    );

    const subscription = await db
      .prepare("SELECT plan, status, expires_at FROM subscriptions WHERE user_id = ?")
      .bind(userId)
      .first<{ plan: string; status: string; expires_at: string }>();
    assert.deepEqual(subscription, {
      plan: "pro",
      status: "active",
      expires_at: "2027-01-15T00:00:00.000Z",
    });

    await db
      .prepare(
        `INSERT INTO payment_exceptions
          (chain_id, tx_hash, log_index, from_address, to_address, contract_address, amount_raw, reason, details_json)
         VALUES (56, ?, 0, ?, ?, ?, '10000000000000000000', 'wrong_contract', ?)`,
      )
      .bind(TX_A, SENDER, ADDR_A, `0x${"9".repeat(40)}`, JSON.stringify({ note: "fake USDT symbol" }))
      .run();

    await assert.rejects(
      db
        .prepare(
          `INSERT INTO payment_exceptions
            (chain_id, tx_hash, log_index, from_address, to_address, contract_address, amount_raw, reason)
           VALUES (56, ?, 0, ?, ?, ?, '10000000000000000000', 'wrong_contract')`,
        )
        .bind(TX_A, SENDER, ADDR_A, `0x${"9".repeat(40)}`)
        .run(),
      /UNIQUE constraint failed/,
    );

    const exception = await db
      .prepare("SELECT reason, status, amount_raw FROM payment_exceptions")
      .first<{ reason: string; status: string; amount_raw: string }>();
    assert.deepEqual(exception, {
      reason: "wrong_contract",
      status: "open",
      amount_raw: "10000000000000000000",
    });
  } finally {
    db.close();
  }
});

test("Day 6 validation tables constrain flows, lead types/statuses and event names", async () => {
  const db = createTestDatabase();
  try {
    await db
      .prepare(
        `INSERT INTO validation_sessions (telegram_user_id, flow, step, answers_json, source)
         VALUES (9001, 'ads', 'awaiting_project', '{"project":"x"}', 'start:ads')`,
      )
      .run();

    // One active session per Telegram user (upsert replaces it).
    await db
      .prepare(
        `INSERT INTO validation_sessions (telegram_user_id, flow, step, answers_json, source)
         VALUES (9001, 'monetize', 'awaiting_channel', '{}', 'start:monetize')
         ON CONFLICT(telegram_user_id) DO UPDATE SET flow = excluded.flow, step = excluded.step`,
      )
      .run();
    const session = await db
      .prepare("SELECT flow, step FROM validation_sessions WHERE telegram_user_id = 9001")
      .first<{ flow: string; step: string }>();
    assert.deepEqual(session, { flow: "monetize", step: "awaiting_channel" });

    await assert.rejects(
      db
        .prepare("INSERT INTO validation_sessions (telegram_user_id, flow, step) VALUES (9002, 'bogus', 'x')")
        .run(),
      /CHECK constraint failed/,
    );
    await assert.rejects(
      db
        .prepare("INSERT INTO validation_sessions (telegram_user_id, flow, step) VALUES (0, 'ads', 'x')")
        .run(),
      /CHECK constraint failed/,
    );

    await db
      .prepare(
        `INSERT INTO validation_leads (lead_type, telegram_user_id, channel_username, status, answers_json, summary)
         VALUES ('advertiser', 9001, 'testchan', 'qualified', '{"budget":"100_300"}', 'ملخص')`,
      )
      .run();
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO validation_leads (lead_type, telegram_user_id, status, answers_json, summary)
           VALUES ('spam', 9001, 'new', '{}', 'x')`,
        )
        .run(),
      /CHECK constraint failed/,
    );
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO validation_leads (lead_type, telegram_user_id, status, answers_json, summary)
           VALUES ('owner', 9001, 'bogus', '{}', 'x')`,
        )
        .run(),
      /CHECK constraint failed/,
    );

    await db
      .prepare("INSERT INTO validation_events (event_name, page, source, telegram_user_id) VALUES ('ads_view', '/ads/', 'direct', NULL)")
      .run();
    await assert.rejects(
      db
        .prepare("INSERT INTO validation_events (event_name, page) VALUES ('purchase', '/ads/')")
        .run(),
      /CHECK constraint failed/,
    );
  } finally {
    db.close();
  }
});

test("Day 4 ledger, balances, reminders and channel links enforce idempotency and integrity", async () => {
  const db = createTestDatabase();
  try {
    const userId = await insertUser(db, 4001);
    const channelId = await insertChannel(db, "ledgerchan");
    const amountRaw = "11000000000000000000";

    await db
      .prepare("INSERT INTO account_balances (user_id, balance_raw, updated_at) VALUES (?, ?, ?)")
      .bind(userId, amountRaw, nowIso())
      .run();

    // Balances and ledger amounts are uint256 decimal strings only.
    await assert.rejects(
      db
        .prepare("UPDATE account_balances SET balance_raw = '10.5' WHERE user_id = ?")
        .bind(userId)
        .run(),
      /CHECK constraint failed/,
    );

    await db
      .prepare(
        `INSERT INTO ledger_entries
           (user_id, entry_type, direction, amount_raw, balance_after_raw, idempotency_key, created_at)
         VALUES (?, 'deposit', 'credit', ?, ?, ?, ?)`,
      )
      .bind(userId, amountRaw, amountRaw, "deposit:56:tx:0", nowIso())
      .run();

    // Replaying the same idempotency key is rejected at the database boundary too.
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO ledger_entries
             (user_id, entry_type, direction, amount_raw, balance_after_raw, idempotency_key, created_at)
           VALUES (?, 'deposit', 'credit', ?, ?, 'deposit:56:tx:0', ?)`,
        )
        .bind(userId, amountRaw, amountRaw, nowIso())
        .run(),
      /UNIQUE constraint failed: ledger_entries.idempotency_key/,
    );
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO ledger_entries
             (user_id, entry_type, direction, amount_raw, balance_after_raw, idempotency_key)
           VALUES (?, 'deposit', 'credit', '10.5', ?, 'bad-amount')`,
        )
        .bind(userId, amountRaw)
        .run(),
      /CHECK constraint failed/,
    );

    // Only one active Pro subscription per user may exist.
    await db
      .prepare(
        `INSERT INTO subscriptions (user_id, plan, status, started_at, expires_at)
         VALUES (?, 'pro', 'active', ?, ?)`,
      )
      .bind(userId, "2026-12-15T00:00:00.000Z", "2027-01-14T00:00:00.000Z")
      .run();
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO subscriptions (user_id, plan, status, started_at, expires_at)
           VALUES (?, 'pro', 'active', ?, ?)`,
        )
        .bind(userId, "2026-12-15T00:00:00.000Z", "2027-02-14T00:00:00.000Z")
        .run(),
      /UNIQUE constraint failed/,
    );

    const subscription = await db
      .prepare("SELECT id FROM subscriptions WHERE user_id = ?")
      .bind(userId)
      .first<{ id: number }>();
    assert.ok(subscription);

    // The day-28 reminder can be recorded only once per subscription/expiry period.
    await db
      .prepare(
        `INSERT INTO subscription_reminders (subscription_id, kind, period_end, sent_at)
         VALUES (?, 'expiry_2d', ?, ?)`,
      )
      .bind(Number(subscription.id), "2027-01-14T00:00:00.000Z", nowIso())
      .run();
    await assert.rejects(
      db
        .prepare(
          `INSERT INTO subscription_reminders (subscription_id, kind, period_end, sent_at)
           VALUES (?, 'expiry_2d', ?, ?)`,
        )
        .bind(Number(subscription.id), "2027-01-14T00:00:00.000Z", nowIso())
        .run(),
      /UNIQUE constraint failed/,
    );

    // Linking the same channel/user twice is idempotent (composite primary key).
    await db
      .prepare("INSERT INTO channel_links (channel_id, user_id, linked_at) VALUES (?, ?, ?)")
      .bind(channelId, userId, nowIso())
      .run();
    await assert.rejects(
      db
        .prepare("INSERT INTO channel_links (channel_id, user_id, linked_at) VALUES (?, ?, ?)")
        .bind(channelId, userId, nowIso())
        .run(),
      /UNIQUE constraint failed/,
    );
  } finally {
    db.close();
  }
});
