import assert from "node:assert/strict";
import test from "node:test";
import { processTelegramUpdate } from "../worker/src/bot.ts";
import type { Env } from "../worker/src/env.ts";
import { handleRequest } from "../worker/src/index.ts";
import {
  DAY_MS,
  addDaysIso,
  getAccountBalance,
} from "../worker/src/ledger.ts";
import { runDepositMonitor, type MonitorDeps } from "../worker/src/monitor.ts";
import {
  getOrCreateDepositAddress,
  linkChannelToUser,
  saveChannelSnapshot,
} from "../worker/src/repository.ts";
import type {
  AnswerCallbackQueryPayload,
  AnswerInlineQueryPayload,
  SendMessagePayload,
  TelegramSender,
  TelegramUpdate,
} from "../worker/src/telegram.ts";
import { USDT_BEP20_ADDRESS } from "../payments/bep20.ts";
import {
  createTestDatabase,
  readTestXpub,
  type SqliteD1Database,
} from "./helpers/sqlite-d1.ts";
import {
  createMockBscFetch,
  makeTransferLog,
  type MockBscState,
} from "./helpers/mock-bsc.ts";

const T0 = "2026-12-15T14:00:00.000Z";
const USDT_UNIT = 1_000_000_000_000_000_000n;
const usdt = (whole: bigint): bigint => whole * USDT_UNIT;
const txHash = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;

class CaptureTelegram implements TelegramSender {
  messages: SendMessagePayload[] = [];
  answers: AnswerCallbackQueryPayload[] = [];
  inlineAnswers: AnswerInlineQueryPayload[] = [];

  async sendMessage(payload: SendMessagePayload): Promise<void> {
    this.messages.push(payload);
  }

  async answerCallbackQuery(payload: AnswerCallbackQueryPayload): Promise<void> {
    this.answers.push(payload);
  }

  async answerInlineQuery(payload: AnswerInlineQueryPayload): Promise<void> {
    this.inlineAnswers.push(payload);
  }
}

function createEnv(db: SqliteD1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    BEP20_XPUB: readTestXpub(),
    TELEGRAM_BOT_TOKEN: "TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: "test-secret",
    PUBLIC_BASE_URL: "https://kit.example.test",
    SNAPSHOT_MAX_AGE_HOURS: "24",
    BSC_RPC_URLS: "https://rpc-a.test,https://rpc-b.test",
    ...overrides,
  };
}

async function createUserWithAddress(
  db: SqliteD1Database,
  telegramUserId: number,
  nowIso = T0,
): Promise<{ userId: number; depositAddressId: number; address: string }> {
  const stored = await getOrCreateDepositAddress(
    db,
    readTestXpub(),
    {
      id: telegramUserId,
      username: `user${telegramUserId}`,
      first_name: "Tester",
      language_code: "ar",
    },
    nowIso,
  );
  const user = await db
    .prepare("SELECT id FROM users WHERE telegram_user_id = ?")
    .bind(telegramUserId)
    .first<{ id: number }>();
  assert.ok(user);
  const deposit = await db
    .prepare("SELECT id FROM deposit_addresses WHERE user_id = ?")
    .bind(user.id)
    .first<{ id: number }>();
  assert.ok(deposit);
  return {
    userId: Number(user.id),
    depositAddressId: Number(deposit.id),
    address: stored.address,
  };
}

function monitorDeps(
  db: SqliteD1Database,
  telegram: TelegramSender,
  fetchImpl: typeof fetch,
  nowIso: string,
  envOverrides: Partial<Env> = {},
): MonitorDeps {
  return {
    db,
    env: createEnv(db, envOverrides),
    telegram,
    fetchImpl,
    lookbackBlocks: 100,
    logChunkBlocks: 50,
    timeoutMs: 5_000,
    now: () => new Date(nowIso),
  };
}

function shiftIso(iso: string, ms: number): string {
  const base = Date.parse(iso);
  assert.ok(Number.isFinite(base));
  return new Date(base + ms).toISOString();
}

async function seedSnapshot(db: SqliteD1Database, username = "prochan", title = "قناة Pro"): Promise<void> {
  await saveChannelSnapshot(db, {
    username,
    title,
    subscribers: 12400,
    subscribersRaw: "12.4K",
    posts: [
      {
        postId: `${username}/101`,
        datetime: "2026-12-15T10:00:00+00:00",
        views: 1200,
        viewsRaw: "1.2K",
        textLength: 20,
        hasText: true,
        hasArabic: true,
      },
    ],
    capturedAt: T0,
    runId: "run-day4-kit",
    source: "t.me/s",
    gateVerdict: "PASS",
  });
}

test("partial deposit 5 USDT is credited with exact shortfall message, then 6 USDT completes Pro activation and leaves 1 USDT", async () => {
  const db = createTestDatabase();
  try {
    const user = await createUserWithAddress(db, 9101);
    const telegram = new CaptureTelegram();
    const state: MockBscState = {
      latestBlock: 100n,
      logs: [
        makeTransferLog({
          txHash: txHash(1n),
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(5n),
        }),
      ],
    };
    // latest=109, log block=100 => confirmations = 10
    state.latestBlock = 109n;
    const mock = createMockBscFetch(state);

    const first = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));

    assert.equal(first.newDeposits, 1);
    assert.equal(first.creditsApplied, 1);
    assert.equal(first.proActivated, 0);
    assert.equal(first.shortfallNotices, 1);
    assert.equal(first.duplicateDeposits, 0);

    const deposit = await db
      .prepare(
        `SELECT chain_id, tx_hash, log_index, contract_address, amount_raw, confirmations, finalized, credited_at
         FROM deposits`,
      )
      .first<{
        chain_id: number;
        tx_hash: string;
        log_index: number;
        contract_address: string;
        amount_raw: string;
        confirmations: number;
        finalized: number;
        credited_at: string | null;
      }>();
    assert.ok(deposit);
    assert.equal(deposit.chain_id, 56);
    assert.equal(deposit.tx_hash, txHash(1n));
    assert.equal(deposit.log_index, 0);
    assert.equal(deposit.contract_address.toLowerCase(), USDT_BEP20_ADDRESS.toLowerCase());
    assert.equal(deposit.amount_raw, "5000000000000000000");
    assert.equal(deposit.confirmations, 10);
    assert.equal(deposit.finalized, 1);
    assert.equal(deposit.credited_at, T0);

    assert.equal(await getAccountBalance(db, user.userId), usdt(5n));
    assert.equal(telegram.messages.length, 1);
    assert.equal(telegram.messages[0].chat_id, 9101);
    assert.equal(telegram.messages[0].text, "وصل 5 USDT؛ رصيدك الحالي 5، أضف 5 للتفعيل");

    const subCount = await db
      .prepare("SELECT COUNT(*) AS count FROM subscriptions WHERE user_id = ?")
      .bind(user.userId)
      .first<{ count: number }>();
    assert.equal(Number(subCount?.count), 0);

    // Second deposit of 6 USDT brings balance to 11 -> charge 10 -> Pro active, 1 USDT left.
    const T1 = "2026-12-16T14:00:00.000Z";
    state.logs.push(
      makeTransferLog({
        txHash: txHash(2n),
        logIndex: 0,
        blockNumber: 110n,
        to: user.address,
        amountRaw: usdt(6n),
      }),
    );
    state.latestBlock = 119n;

    const second = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T1));

    assert.equal(second.newDeposits, 1);
    assert.equal(second.creditsApplied, 1);
    assert.equal(second.proActivated, 1);
    assert.equal(second.shortfallNotices, 0);
    assert.equal(await getAccountBalance(db, user.userId), usdt(1n));

    const subscription = await db
      .prepare(
        "SELECT id, plan, status, started_at, expires_at, source_deposit_id FROM subscriptions WHERE user_id = ?",
      )
      .bind(user.userId)
      .first<{
        id: number;
        plan: string;
        status: string;
        started_at: string;
        expires_at: string;
        source_deposit_id: number;
      }>();
    assert.ok(subscription);
    assert.equal(subscription.plan, "pro");
    assert.equal(subscription.status, "active");
    assert.equal(subscription.started_at, T1);
    assert.equal(subscription.expires_at, addDaysIso(T1, 30));
    assert.ok(subscription.source_deposit_id > 0);

    const ledger = await db
      .prepare(
        `SELECT entry_type, direction, amount_raw, balance_after_raw, idempotency_key
         FROM ledger_entries WHERE user_id = ? ORDER BY id ASC`,
      )
      .bind(user.userId)
      .all<{
        entry_type: string;
        direction: string;
        amount_raw: string;
        balance_after_raw: string;
        idempotency_key: string;
      }>();
    assert.deepEqual(ledger.results, [
      {
        entry_type: "deposit",
        direction: "credit",
        amount_raw: "5000000000000000000",
        balance_after_raw: "5000000000000000000",
        idempotency_key: `deposit:56:${txHash(1n)}:0`,
      },
      {
        entry_type: "deposit",
        direction: "credit",
        amount_raw: "6000000000000000000",
        balance_after_raw: "11000000000000000000",
        idempotency_key: `deposit:56:${txHash(2n)}:0`,
      },
      {
        entry_type: "subscription",
        direction: "debit",
        amount_raw: "10000000000000000000",
        balance_after_raw: "1000000000000000000",
        idempotency_key: `subscription:deposit:${subscription.source_deposit_id}`,
      },
    ]);

    assert.equal(telegram.messages.length, 2);
    assert.match(telegram.messages[1].text, /تم تفعيل اشتراك Pro/);
    assert.match(telegram.messages[1].text, /10 USDT/);
    assert.match(telegram.messages[1].text, /1 USDT/);
    assert.match(telegram.messages[1].text, /2027-01-15 14:00 UTC/);
  } finally {
    db.close();
  }
});

test("11 USDT deposit activates Pro for 30 days and keeps exactly 1 USDT in the ledger", async () => {
  const db = createTestDatabase();
  try {
    const user = await createUserWithAddress(db, 9201);
    const telegram = new CaptureTelegram();
    const state: MockBscState = {
      latestBlock: 109n,
      logs: [
        makeTransferLog({
          txHash: txHash(11n),
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(11n),
        }),
      ],
    };
    const mock = createMockBscFetch(state);

    const summary = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));

    assert.equal(summary.newDeposits, 1);
    assert.equal(summary.creditsApplied, 1);
    assert.equal(summary.proActivated, 1);
    assert.equal(summary.shortfallNotices, 0);
    assert.equal(await getAccountBalance(db, user.userId), usdt(1n));

    const subscription = await db
      .prepare("SELECT plan, status, started_at, expires_at FROM subscriptions")
      .first<{ plan: string; status: string; started_at: string; expires_at: string }>();
    assert.deepEqual(subscription, {
      plan: "pro",
      status: "active",
      started_at: T0,
      expires_at: "2027-01-14T14:00:00.000Z", // T0 + 30 days
    });

    const ledger = await db
      .prepare(
        "SELECT entry_type, direction, amount_raw, balance_after_raw FROM ledger_entries ORDER BY id ASC",
      )
      .all<{ entry_type: string; direction: string; amount_raw: string; balance_after_raw: string }>();
    assert.deepEqual(ledger.results, [
      {
        entry_type: "deposit",
        direction: "credit",
        amount_raw: "11000000000000000000",
        balance_after_raw: "11000000000000000000",
      },
      {
        entry_type: "subscription",
        direction: "debit",
        amount_raw: "10000000000000000000",
        balance_after_raw: "1000000000000000000",
      },
    ]);

    const deposit = await db
      .prepare("SELECT finalized, confirmations, credited_at FROM deposits")
      .first<{ finalized: number; confirmations: number; credited_at: string | null }>();
    assert.equal(deposit?.finalized, 1);
    assert.equal(deposit?.confirmations, 10);
    assert.equal(deposit?.credited_at, T0);

    assert.equal(telegram.messages.length, 1);
    assert.match(telegram.messages[0].text, /تم تفعيل اشتراك Pro/);
    assert.match(telegram.messages[0].text, /رصيدك المتبقي: 1 USDT/);
  } finally {
    db.close();
  }
});

test("deposits wait for 10 confirmations before being recorded or credited", async () => {
  const db = createTestDatabase();
  try {
    const user = await createUserWithAddress(db, 9301);
    const telegram = new CaptureTelegram();
    const state: MockBscState = {
      latestBlock: 109n,
      ignoreLogFilter: true, // force the scanner to apply its own confirmation check
      logs: [
        makeTransferLog({
          txHash: txHash(31n),
          logIndex: 0,
          blockNumber: 101n, // 109 - 101 + 1 = 9 confirmations -> not final
          to: user.address,
          amountRaw: usdt(11n),
        }),
      ],
    };
    const mock = createMockBscFetch(state);

    const pending = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));
    assert.equal(pending.scannedTransfers, 0);
    assert.equal(pending.newDeposits, 0);
    assert.equal(await getAccountBalance(db, user.userId), 0n);
    const emptyDeposits = await db
      .prepare("SELECT COUNT(*) AS count FROM deposits")
      .first<{ count: number }>();
    assert.equal(Number(emptyDeposits?.count), 0);
    assert.equal(telegram.messages.length, 0);

    // One more block => 10 confirmations exactly => finalized and credited.
    state.latestBlock = 110n;
    const finalized = await runDepositMonitor(
      monitorDeps(db, telegram, mock.fetchImpl, T0),
    );
    assert.equal(finalized.scannedTransfers, 1);
    assert.equal(finalized.newDeposits, 1);
    assert.equal(finalized.proActivated, 1);
    const deposit = await db
      .prepare("SELECT confirmations, finalized, amount_raw FROM deposits")
      .first<{ confirmations: number; finalized: number; amount_raw: string }>();
    assert.deepEqual(deposit, {
      confirmations: 10,
      finalized: 1,
      amount_raw: "11000000000000000000",
    });
    assert.equal(await getAccountBalance(db, user.userId), usdt(1n));
  } finally {
    db.close();
  }
});

test("same (tx_hash, log_index) is never double-credited, while another log_index in the same tx is a distinct deposit", async () => {
  const db = createTestDatabase();
  try {
    const user = await createUserWithAddress(db, 9401);
    const telegram = new CaptureTelegram();
    const sharedTx = txHash(41n);
    const state: MockBscState = {
      latestBlock: 109n,
      logs: [
        makeTransferLog({
          txHash: sharedTx,
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(11n),
        }),
      ],
    };
    const mock = createMockBscFetch(state);

    const first = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));
    assert.equal(first.newDeposits, 1);
    assert.equal(first.proActivated, 1);
    assert.equal(await getAccountBalance(db, user.userId), usdt(1n));
    assert.equal(telegram.messages.length, 1);

    // Replay the exact same log by resetting the monitor cursor (simulates overlapping/repeated scans).
    await db.prepare("DELETE FROM monitor_state").run();
    const replay = await runDepositMonitor(
      monitorDeps(db, telegram, mock.fetchImpl, shiftIso(T0, 60_000)),
    );
    assert.equal(replay.scannedTransfers, 1);
    assert.equal(replay.newDeposits, 0);
    assert.equal(replay.duplicateDeposits, 1);
    assert.equal(replay.creditsApplied, 0);
    assert.equal(replay.proActivated, 0);
    assert.equal(await getAccountBalance(db, user.userId), usdt(1n));
    assert.equal(telegram.messages.length, 1);

    let depositCount = await db
      .prepare("SELECT COUNT(*) AS count FROM deposits")
      .first<{ count: number }>();
    assert.equal(Number(depositCount?.count), 1);
    let ledgerCount = await db
      .prepare("SELECT COUNT(*) AS count FROM ledger_entries")
      .first<{ count: number }>();
    assert.equal(Number(ledgerCount?.count), 2);

    // Same tx hash, different log_index -> separate Transfer event, gets credited (1 + 5 = 6 < 10).
    state.logs.push(
      makeTransferLog({
        txHash: sharedTx,
        logIndex: 1,
        blockNumber: 100n,
        to: user.address,
        amountRaw: usdt(5n),
      }),
    );
    await db.prepare("DELETE FROM monitor_state").run();
    const secondLog = await runDepositMonitor(
      monitorDeps(db, telegram, mock.fetchImpl, shiftIso(T0, 120_000)),
    );
    assert.equal(secondLog.scannedTransfers, 2);
    assert.equal(secondLog.newDeposits, 1);
    assert.equal(secondLog.duplicateDeposits, 1);
    assert.equal(secondLog.creditsApplied, 1);
    assert.equal(secondLog.shortfallNotices, 1);
    assert.equal(await getAccountBalance(db, user.userId), usdt(6n));
    assert.equal(telegram.messages.length, 2);
    assert.equal(
      telegram.messages[1].text,
      "وصل 5 USDT؛ رصيدك الحالي 6، أضف 4 للتفعيل",
    );

    const deposits = await db
      .prepare("SELECT tx_hash, log_index, amount_raw FROM deposits ORDER BY log_index ASC")
      .all<{ tx_hash: string; log_index: number; amount_raw: string }>();
    assert.deepEqual(deposits.results, [
      { tx_hash: sharedTx, log_index: 0, amount_raw: "11000000000000000000" },
      { tx_hash: sharedTx, log_index: 1, amount_raw: "5000000000000000000" },
    ]);
    depositCount = await db
      .prepare("SELECT COUNT(*) AS count FROM deposits")
      .first<{ count: number }>();
    assert.equal(Number(depositCount?.count), 2);
    ledgerCount = await db
      .prepare("SELECT COUNT(*) AS count FROM ledger_entries")
      .first<{ count: number }>();
    assert.equal(Number(ledgerCount?.count), 3);
  } finally {
    db.close();
  }
});

test("RPC fallback skips HTTP errors and wrong chainId endpoints, and all-down RPC fails closed", async () => {
  const db = createTestDatabase();
  try {
    const user = await createUserWithAddress(db, 9501);
    const telegram = new CaptureTelegram();
    const goodState: MockBscState = {
      latestBlock: 109n,
      logs: [
        makeTransferLog({
          txHash: txHash(51n),
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(11n),
        }),
      ],
    };
    const wrongChainState: MockBscState = { latestBlock: 109n, logs: [], chainId: 97n };
    const good = createMockBscFetch(goodState);
    const wrongChain = createMockBscFetch(wrongChainState);
    let badCalls = 0;

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://bad.rpc")) {
        badCalls += 1;
        return new Response("down", { status: 503 });
      }
      if (url.startsWith("https://wrong.rpc")) return wrongChain.fetchImpl(input, init);
      return good.fetchImpl(input, init);
    }) as typeof fetch;

    const envOverrides: Partial<Env> = {
      BSC_RPC_URLS: "https://bad.rpc,https://wrong.rpc,https://good.rpc",
    };
    const summary = await runDepositMonitor(
      monitorDeps(db, telegram, fetchImpl, T0, envOverrides),
    );

    assert.equal(summary.rpcHost, "good.rpc");
    assert.equal(summary.failedEndpoints.length, 2);
    assert.match(summary.failedEndpoints[0], /bad\.rpc/);
    assert.match(summary.failedEndpoints[1], /wrong\.rpc/);
    assert.equal(badCalls, 1);
    assert.ok(wrongChain.calls.some((call) => call.method === "eth_chainId"));
    assert.ok(good.calls.some((call) => call.method === "eth_getLogs"));
    assert.equal(summary.proActivated, 1);
    assert.equal(await getAccountBalance(db, user.userId), usdt(1n));

    // All endpoints down => fail closed, cursor and balances stay untouched.
    const balanceBefore = await getAccountBalance(db, user.userId);
    await assert.rejects(
      runDepositMonitor(
        monitorDeps(
          db,
          telegram,
          (async () => new Response("down", { status: 503 })) as typeof fetch,
          shiftIso(T0, 3_600_000),
          { BSC_RPC_URLS: "https://bad.rpc,https://bad2.rpc" },
        ),
      ),
      /No healthy BSC RPC endpoint found/,
    );
    assert.equal(await getAccountBalance(db, user.userId), balanceBefore);
    assert.equal(telegram.messages.length, 1);
  } finally {
    db.close();
  }
});

test("day-28 reminder is sent once, auto-renewal at expiry uses balance and leaves 5 USDT, then insufficient balance marks expired", async () => {
  const db = createTestDatabase();
  try {
    const user = await createUserWithAddress(db, 9601);
    const telegram = new CaptureTelegram();
    const state: MockBscState = {
      latestBlock: 109n,
      logs: [
        makeTransferLog({
          txHash: txHash(61n),
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(25n),
        }),
      ],
    };
    const mock = createMockBscFetch(state);

    // 25 USDT deposit => charge 10 for Pro, leave 15 USDT for future renewal.
    const initial = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));
    assert.equal(initial.proActivated, 1);
    assert.equal(await getAccountBalance(db, user.userId), usdt(15n));
    const subscription = await db
      .prepare("SELECT id, started_at, expires_at FROM subscriptions")
      .first<{ id: number; started_at: string; expires_at: string }>();
    assert.ok(subscription);
    assert.equal(subscription.started_at, T0);
    assert.equal(subscription.expires_at, addDaysIso(T0, 30));

    // Day 28 + 1 hour: within 2 days of expiry => reminder sent exactly once.
    state.logs = [];
    state.latestBlock = 120n;
    const day28 = shiftIso(T0, 28 * DAY_MS + 3_600_000);
    const reminded = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, day28));
    assert.equal(reminded.remindersSent, 1);
    assert.equal(reminded.renewalsCharged, 0);
    assert.equal(telegram.messages.length, 2);
    assert.match(telegram.messages[1].text, /تذكير/);
    assert.match(telegram.messages[1].text, /ينتهي خلال يومين/);
    assert.match(telegram.messages[1].text, /15 USDT/);
    assert.match(telegram.messages[1].text, /رصيدك كافٍ للتجديد التلقائي/);
    const reminderRows = await db
      .prepare("SELECT COUNT(*) AS count FROM subscription_reminders")
      .first<{ count: number }>();
    assert.equal(Number(reminderRows?.count), 1);

    const duplicateReminder = await runDepositMonitor(
      monitorDeps(db, telegram, mock.fetchImpl, shiftIso(day28, 3_600_000)),
    );
    assert.equal(duplicateReminder.remindersSent, 0);
    assert.equal(telegram.messages.length, 2);

    // After expiry: balance 15 >= 10 => auto-renew 30 days, deduct 10, balance 5.
    state.latestBlock = 121n;
    const afterExpiry = shiftIso(T0, 30 * DAY_MS + 3_600_000);
    const renewed = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, afterExpiry));
    assert.equal(renewed.renewalsCharged, 1);
    assert.equal(renewed.subscriptionsExpired, 0);
    assert.equal(await getAccountBalance(db, user.userId), usdt(5n));
    assert.equal(telegram.messages.length, 3);
    assert.match(telegram.messages[2].text, /تم تجديد اشتراك Pro تلقائيًا/);
    assert.match(telegram.messages[2].text, /5 USDT/);

    const renewedSub = await db
      .prepare("SELECT status, started_at, expires_at FROM subscriptions WHERE id = ?")
      .bind(subscription.id)
      .first<{ status: string; started_at: string; expires_at: string }>();
    assert.deepEqual(renewedSub, {
      status: "active",
      started_at: afterExpiry,
      expires_at: addDaysIso(afterExpiry, 30),
    });

    const ledger = await db
      .prepare(
        "SELECT entry_type, direction, amount_raw, balance_after_raw, memo FROM ledger_entries ORDER BY id ASC",
      )
      .all<{
        entry_type: string;
        direction: string;
        amount_raw: string;
        balance_after_raw: string;
        memo: string | null;
      }>();
    assert.equal(ledger.results.length, 3);
    assert.deepEqual(ledger.results[2], {
      entry_type: "subscription",
      direction: "debit",
      amount_raw: "10000000000000000000",
      balance_after_raw: "5000000000000000000",
      memo: "pro_renewal",
    });

    // Re-running at the same moment does not double-renew.
    const renewedReplay = await runDepositMonitor(
      monitorDeps(db, telegram, mock.fetchImpl, shiftIso(afterExpiry, 60_000)),
    );
    assert.equal(renewedReplay.renewalsCharged, 0);
    assert.equal(await getAccountBalance(db, user.userId), usdt(5n));
    assert.equal(telegram.messages.length, 3);

    // Renewed period also expires; balance 5 < 10 => mark expired, keep balance untouched.
    state.latestBlock = 122n;
    const secondExpiry = shiftIso(afterExpiry, 30 * DAY_MS + 3_600_000);
    const expired = await runDepositMonitor(
      monitorDeps(db, telegram, mock.fetchImpl, secondExpiry),
    );
    assert.equal(expired.renewalsCharged, 0);
    assert.equal(expired.subscriptionsExpired, 1);
    assert.equal(await getAccountBalance(db, user.userId), usdt(5n));
    assert.equal(telegram.messages.length, 3);
    const expiredSub = await db
      .prepare("SELECT status FROM subscriptions WHERE id = ?")
      .bind(subscription.id)
      .first<{ status: string }>();
    assert.equal(expiredSub?.status, "expired");
  } finally {
    db.close();
  }
});

test("/kit/<channel> drops the watermark for a channel linked to an active Pro user and restores it after expiry", async () => {
  const db = createTestDatabase();
  try {
    await seedSnapshot(db, "prochan", "قناة Pro");
    const user = await createUserWithAddress(db, 9701);
    const link = await linkChannelToUser(db, "prochan", user.userId, T0);
    assert.deepEqual(link, { channelId: 1, linkedNow: true });

    const env = createEnv(db);
    const overrides = { now: () => new Date(T0) };

    // Linked but no active Pro subscription -> still watermarked.
    const free = await handleRequest(new Request("https://kit.example.test/kit/prochan"), env, overrides);
    assert.equal(free.status, 200);
    assert.equal(free.headers.get("x-channelscope-watermark"), "free");
    const freeHtml = await free.text();
    assert.match(freeHtml, /watermark-layer/);
    assert.match(freeHtml, /نسخة مجانية بعلامة مائية/);
    assert.match(freeHtml, /علامة مائية/);
    assert.match(freeHtml, /قناة Pro/);

    // Activate Pro through a real finalized 11 USDT deposit -> clean Media Kit.
    const telegram = new CaptureTelegram();
    const state: MockBscState = {
      latestBlock: 109n,
      logs: [
        makeTransferLog({
          txHash: txHash(71n),
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(11n),
        }),
      ],
    };
    const mock = createMockBscFetch(state);
    const summary = await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));
    assert.equal(summary.proActivated, 1);

    const proOverrides = { now: () => new Date(shiftIso(T0, 3_600_000)) };
    const pro = await handleRequest(new Request("https://kit.example.test/kit/prochan"), env, proOverrides);
    assert.equal(pro.status, 200);
    assert.equal(pro.headers.get("x-channelscope-watermark"), "pro");
    const proHtml = await pro.text();
    assert.match(proHtml, /قناة Pro/);
    assert.match(proHtml, /12\.4K \(12,400\)/);
    assert.match(proHtml, /✨ Pro/);
    assert.match(proHtml, /Media Kit \(Pro\)/);
    assert.doesNotMatch(proHtml, /watermark/i);
    assert.ok(!proHtml.includes("نسخة مجانية"));
    assert.ok(!proHtml.includes("علامة مائية"));
    assert.ok(!proHtml.includes("watermark-layer"));

    // After the 30-day subscription expires, the page falls back to the watermarked free version.
    const expiredOverrides = { now: () => new Date(addDaysIso(T0, 31)) };
    const expired = await handleRequest(
      new Request("https://kit.example.test/kit/prochan"),
      env,
      expiredOverrides,
    );
    assert.equal(expired.status, 200);
    assert.equal(expired.headers.get("x-channelscope-watermark"), "free");
    const expiredHtml = await expired.text();
    assert.match(expiredHtml, /watermark-layer/);
    assert.ok(expiredHtml.includes("علامة مائية"));

    // Opt-out is still respected even if the channel was linked to Pro.
    await db.prepare("UPDATE channels SET opted_out_at = ? WHERE username = 'prochan'").bind(T0).run();
    const optedOut = await handleRequest(
      new Request("https://kit.example.test/kit/prochan"),
      env,
      proOverrides,
    );
    assert.equal(optedOut.status, 410);
  } finally {
    db.close();
  }
});

test("bot /link requires an active Pro subscription, links an analyzed channel after activation, and card/kit reflect Pro", async () => {
  const db = createTestDatabase();
  try {
    await seedSnapshot(db, "prochan", "قناة Pro");
    const user = await createUserWithAddress(db, 9801);
    const telegram = new CaptureTelegram();
    const env = createEnv(db);
    const noNetwork = (async () => {
      throw new Error("no network expected in /link test");
    }) as typeof fetch;

    const linkUpdate = (text: string, updateId: number): TelegramUpdate => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: {
          id: 9801,
          is_bot: false,
          first_name: "Tester",
          username: "user9801",
        },
        chat: { id: 9801, type: "private" },
        text,
      },
    });
    const botDeps = {
      db,
      env,
      telegram,
      fetchImpl: noNetwork,
      now: () => new Date(T0),
      baseUrl: "https://kit.example.test",
    };

    // Not Pro yet -> refused, no link created.
    await processTelegramUpdate(linkUpdate("/link @prochan", 1), botDeps);
    assert.match(telegram.messages[0].text, /متاح لمشتركي Pro النشطين/);
    let links = await db.prepare("SELECT COUNT(*) AS count FROM channel_links").first<{ count: number }>();
    assert.equal(Number(links?.count), 0);

    // Finalized 11 USDT deposit activates Pro.
    const state: MockBscState = {
      latestBlock: 109n,
      logs: [
        makeTransferLog({
          txHash: txHash(81n),
          logIndex: 0,
          blockNumber: 100n,
          to: user.address,
          amountRaw: usdt(11n),
        }),
      ],
    };
    const mock = createMockBscFetch(state);
    await runDepositMonitor(monitorDeps(db, telegram, mock.fetchImpl, T0));

    // Active Pro can link the analyzed channel.
    await processTelegramUpdate(linkUpdate("/link @prochan", 2), {
      ...botDeps,
      now: () => new Date(shiftIso(T0, 60_000)),
    });
    const linkReply = telegram.messages[telegram.messages.length - 1];
    assert.match(linkReply.text, /تم ربط @prochan/);

    const linkRow = await db
      .prepare("SELECT channel_id, user_id FROM channel_links")
      .first<{ channel_id: number; user_id: number }>();
    assert.deepEqual(linkRow, { channel_id: 1, user_id: user.userId });

    const kit = await handleRequest(
      new Request("https://kit.example.test/kit/prochan"),
      env,
      { now: () => new Date(shiftIso(T0, 120_000)) },
    );
    assert.equal(kit.status, 200);
    assert.equal(kit.headers.get("x-channelscope-watermark"), "pro");
    assert.doesNotMatch(await kit.text(), /watermark/i);
  } finally {
    db.close();
  }
});
