import type { D1DatabaseLike } from "../../shared/d1.ts";
import { formatUsdt } from "../../payments/bep20.ts";

/**
 * Ledger + Pro subscription state transitions (Day 4).
 *
 * Money invariants:
 * - Every amount is a raw 18-decimal uint256 BigInt in code and canonical decimal TEXT in D1.
 * - Balance arithmetic happens in BigInt, never SQL/Number/float.
 * - Balance updates use compare-and-set in a D1 batch with a unique ledger idempotency key,
 *   so replaying the same deposit or renewal never double-credits or double-charges.
 */

export const PRO_PRICE_RAW = 10_000_000_000_000_000_000n; // 10 USDT * 10^18
export const PRO_DURATION_DAYS = 30;
export const DAY_MS = 86_400_000;
export const PRO_REMINDER_WINDOW_MS = 2 * DAY_MS; // day 28 of a 30-day period

export type LedgerEntryType = "deposit" | "subscription" | "adjustment";
export type LedgerDirection = "credit" | "debit";

export interface ApplyLedgerEntryInput {
  userId: number;
  entryType: LedgerEntryType;
  direction: LedgerDirection;
  amountRaw: bigint;
  balanceAfter?: never;
  depositId?: number | null;
  subscriptionId?: number | null;
  idempotencyKey: string;
  memo?: string | null;
  nowIso: string;
}

export interface LedgerApplyResult {
  status: "applied" | "duplicate" | "insufficient_funds";
  balanceBefore: bigint;
  balanceAfter: bigint;
  entryId: number | null;
}

export interface ProChargeResult {
  status: "charged" | "insufficient_funds" | "duplicate";
  kind: "activated" | "extended" | "renewed" | null;
  balanceBefore: bigint;
  balanceAfter: bigint;
  subscriptionId: number | null;
  userId: number;
  expiresAt: string | null;
  previousExpiresAt: string | null;
}

export interface SubscriptionWithUser {
  id: number;
  userId: number;
  telegramUserId: number;
  startedAt: string;
  expiresAt: string;
}

const DIGITS_RE = /^[0-9]+$/;

function parseRawAmount(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !DIGITS_RE.test(value)) {
    throw new Error(`${label} is not a valid uint256 decimal string`);
  }
  return BigInt(value);
}

/** Display-only: raw 18-decimal uint256 -> trimmed decimal string, e.g. "11" or "0.5". */
export function formatUsdtAmount(raw: bigint): string {
  if (raw < 0n) throw new Error("Cannot format a negative USDT amount");
  const formatted = formatUsdt(raw);
  if (!formatted.includes(".")) return formatted;
  return formatted.replace(/0+$/, "").replace(/\.$/, "");
}

export function addDaysIso(iso: string, days: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`Invalid ISO timestamp: ${iso}`);
  return new Date(ms + days * DAY_MS).toISOString();
}

export async function ensureAccountBalance(
  db: D1DatabaseLike,
  userId: number,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO account_balances (user_id, balance_raw, updated_at)
       VALUES (?, '0', ?)
       ON CONFLICT(user_id) DO NOTHING`,
    )
    .bind(userId, nowIso)
    .run();
}

export async function getAccountBalance(db: D1DatabaseLike, userId: number): Promise<bigint> {
  const row = await db
    .prepare("SELECT balance_raw FROM account_balances WHERE user_id = ?")
    .bind(userId)
    .first<{ balance_raw: string }>();
  if (!row) return 0n;
  return parseRawAmount(row.balance_raw, "account_balances.balance_raw");
}

/**
 * Applies a credit/debit to account_balances and appends a ledger entry atomically.
 * Duplicate idempotency keys are no-ops.
 */
export async function applyLedgerEntry(
  db: D1DatabaseLike,
  input: ApplyLedgerEntryInput,
): Promise<LedgerApplyResult> {
  if (!Number.isSafeInteger(input.userId) || input.userId <= 0) {
    throw new Error("Invalid user id for ledger entry");
  }
  if (input.amountRaw <= 0n) {
    throw new Error("Ledger amount must be a positive BigInt");
  }
  const key = input.idempotencyKey.trim();
  if (!key) throw new Error("Ledger idempotency key is required");

  const amountRawText = input.amountRaw.toString();
  const depositId = input.depositId ?? null;
  const subscriptionId = input.subscriptionId ?? null;
  const memo = input.memo ?? null;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    await ensureAccountBalance(db, input.userId, input.nowIso);

    const existing = await db
      .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
      .bind(key)
      .first<{ id: number }>();
    if (existing) {
      const current = await getAccountBalance(db, input.userId);
      return {
        status: "duplicate",
        balanceBefore: current,
        balanceAfter: current,
        entryId: Number(existing.id),
      };
    }

    const balanceRow = await db
      .prepare("SELECT balance_raw FROM account_balances WHERE user_id = ?")
      .bind(input.userId)
      .first<{ balance_raw: string }>();
    if (!balanceRow) continue;

    const balanceBefore = parseRawAmount(balanceRow.balance_raw, "account_balances.balance_raw");
    if (input.direction === "debit" && balanceBefore < input.amountRaw) {
      return {
        status: "insufficient_funds",
        balanceBefore,
        balanceAfter: balanceBefore,
        entryId: null,
      };
    }

    const balanceAfter =
      input.direction === "credit"
        ? balanceBefore + input.amountRaw
        : balanceBefore - input.amountRaw;
    const balanceAfterText = balanceAfter.toString();

    try {
      const results = await db.batch([
        db
          .prepare(
            `UPDATE account_balances
             SET balance_raw = ?, updated_at = ?
             WHERE user_id = ? AND balance_raw = ?`,
          )
          .bind(balanceAfterText, input.nowIso, input.userId, balanceRow.balance_raw),
        db
          .prepare(
            `INSERT INTO ledger_entries
               (user_id, entry_type, direction, amount_raw, balance_after_raw,
                deposit_id, subscription_id, idempotency_key, memo, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE (SELECT balance_raw FROM account_balances WHERE user_id = ?) = ?`,
          )
          .bind(
            input.userId,
            input.entryType,
            input.direction,
            amountRawText,
            balanceAfterText,
            depositId,
            subscriptionId,
            key,
            memo,
            input.nowIso,
            input.userId,
            balanceAfterText,
          ),
      ]);

      const balanceChanged = (results[0]?.meta?.changes ?? 0) === 1;
      const entryInserted = (results[1]?.meta?.changes ?? 0) === 1;

      if (balanceChanged && entryInserted) {
        const inserted = await db
          .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
          .bind(key)
          .first<{ id: number }>();
        return {
          status: "applied",
          balanceBefore,
          balanceAfter,
          entryId: inserted ? Number(inserted.id) : null,
        };
      }
      // CAS failed because another writer changed the balance: retry from a fresh read.
    } catch (error) {
      // A concurrent replay may have inserted the same idempotency key first.
      const raced = await db
        .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
        .bind(key)
        .first<{ id: number }>();
      if (raced) {
        const current = await getAccountBalance(db, input.userId);
        return {
          status: "duplicate",
          balanceBefore: current,
          balanceAfter: current,
          entryId: Number(raced.id),
        };
      }
      throw error;
    }
  }

  throw new Error("Could not apply ledger entry because the balance changed concurrently");
}

interface SubscriptionRow {
  id: number;
  user_id: number;
  started_at: string;
  expires_at: string;
  source_deposit_id: number | null;
}

async function getActiveProRow(
  db: D1DatabaseLike,
  userId: number,
  nowIso: string,
): Promise<SubscriptionRow | null> {
  return db
    .prepare(
      `SELECT id, user_id, started_at, expires_at, source_deposit_id
       FROM subscriptions
       WHERE user_id = ? AND plan = 'pro' AND status = 'active' AND expires_at > ?
       ORDER BY expires_at DESC
       LIMIT 1`,
    )
    .bind(userId, nowIso)
    .first<SubscriptionRow>();
}

export async function isUserPro(
  db: D1DatabaseLike,
  userId: number,
  nowIso: string,
): Promise<boolean> {
  const row = await getActiveProRow(db, userId, nowIso);
  return row !== null;
}

/**
 * Deducts 10 USDT from the user's ledger balance and activates or extends Pro.
 * Called after a finalized deposit when the balance is at least 10 USDT.
 * The idempotency key is tied to the deposit id, so one deposit triggers at most one charge.
 */
export async function activateOrExtendProOnDeposit(
  db: D1DatabaseLike,
  input: { userId: number; depositId: number; nowIso: string },
): Promise<ProChargeResult> {
  const key = `subscription:deposit:${input.depositId}`;
  const amountText = PRO_PRICE_RAW.toString();

  for (let attempt = 0; attempt < 6; attempt += 1) {
    await ensureAccountBalance(db, input.userId, input.nowIso);

    const existingEntry = await db
      .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
      .bind(key)
      .first<{ id: number }>();
    if (existingEntry) {
      const balance = await getAccountBalance(db, input.userId);
      const active = await getActiveProRow(db, input.userId, input.nowIso);
      return {
        status: "duplicate",
        kind: null,
        balanceBefore: balance,
        balanceAfter: balance,
        subscriptionId: active ? Number(active.id) : null,
        userId: input.userId,
        expiresAt: active?.expires_at ?? null,
        previousExpiresAt: active?.expires_at ?? null,
      };
    }

    const balanceRow = await db
      .prepare("SELECT balance_raw FROM account_balances WHERE user_id = ?")
      .bind(input.userId)
      .first<{ balance_raw: string }>();
    if (!balanceRow) continue;
    const balanceBefore = parseRawAmount(balanceRow.balance_raw, "account_balances.balance_raw");
    if (balanceBefore < PRO_PRICE_RAW) {
      return {
        status: "insufficient_funds",
        kind: null,
        balanceBefore,
        balanceAfter: balanceBefore,
        subscriptionId: null,
        userId: input.userId,
        expiresAt: null,
        previousExpiresAt: null,
      };
    }

    const balanceAfterText = (balanceBefore - PRO_PRICE_RAW).toString();
    const active = await getActiveProRow(db, input.userId, input.nowIso);

    const ledgerInsert = db
      .prepare(
        `INSERT INTO ledger_entries
           (user_id, entry_type, direction, amount_raw, balance_after_raw,
            deposit_id, subscription_id, idempotency_key, memo, created_at)
         SELECT ?, 'subscription', 'debit', ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT balance_raw FROM account_balances WHERE user_id = ?) = ?`,
      )
      .bind(
        input.userId,
        amountText,
        balanceAfterText,
        input.depositId,
        active ? Number(active.id) : null,
        key,
        active ? "pro_extension" : "pro_activation",
        input.nowIso,
        input.userId,
        balanceAfterText,
      );

    const balanceUpdate = db
      .prepare(
        `UPDATE account_balances
         SET balance_raw = ?, updated_at = ?
         WHERE user_id = ? AND balance_raw = ?`,
      )
      .bind(balanceAfterText, input.nowIso, input.userId, balanceRow.balance_raw);

    try {
      if (active) {
        const previousExpiresAt = active.expires_at;
        const newExpiresAt = addDaysIso(previousExpiresAt, PRO_DURATION_DAYS);
        const results = await db.batch([
          balanceUpdate,
          ledgerInsert,
          db
            .prepare(
              `UPDATE subscriptions
               SET expires_at = ?, updated_at = ?, source_deposit_id = COALESCE(?, source_deposit_id)
               WHERE id = ?
                 AND EXISTS (SELECT 1 FROM ledger_entries WHERE idempotency_key = ?)`,
            )
            .bind(newExpiresAt, input.nowIso, input.depositId, active.id, key),
        ]);
        const changed = (results[0]?.meta?.changes ?? 0) === 1;
        const logged = (results[1]?.meta?.changes ?? 0) === 1;
        if (changed && logged) {
          return {
            status: "charged",
            kind: "extended",
            balanceBefore,
            balanceAfter: balanceBefore - PRO_PRICE_RAW,
            subscriptionId: Number(active.id),
            userId: input.userId,
            expiresAt: newExpiresAt,
            previousExpiresAt,
          };
        }
      } else {
        const newExpiresAt = addDaysIso(input.nowIso, PRO_DURATION_DAYS);
        const results = await db.batch([
          // Lapsed/leftover active rows are closed before inserting the new active period.
          db
            .prepare(
              `UPDATE subscriptions SET status = 'expired', updated_at = ?
               WHERE user_id = ? AND plan = 'pro' AND status = 'active'`,
            )
            .bind(input.nowIso, input.userId),
          balanceUpdate,
          ledgerInsert,
          db
            .prepare(
              `INSERT INTO subscriptions
                 (user_id, plan, status, started_at, expires_at, source_deposit_id, created_at, updated_at)
               SELECT ?, 'pro', 'active', ?, ?, ?, ?, ?
               WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE idempotency_key = ?)`,
            )
            .bind(
              input.userId,
              input.nowIso,
              newExpiresAt,
              input.depositId,
              input.nowIso,
              input.nowIso,
              key,
            ),
        ]);
        const changed = (results[1]?.meta?.changes ?? 0) === 1;
        const logged = (results[2]?.meta?.changes ?? 0) === 1;
        const created = (results[3]?.meta?.changes ?? 0) === 1;
        if (changed && logged && created) {
          const createdRow = await getActiveProRow(db, input.userId, input.nowIso);
          return {
            status: "charged",
            kind: "activated",
            balanceBefore,
            balanceAfter: balanceBefore - PRO_PRICE_RAW,
            subscriptionId: createdRow ? Number(createdRow.id) : null,
            userId: input.userId,
            expiresAt: newExpiresAt,
            previousExpiresAt: null,
          };
        }
      }
      // CAS lost a race; retry with a fresh balance read. Batch is atomic on duplicates.
    } catch (error) {
      const raced = await db
        .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
        .bind(key)
        .first<{ id: number }>();
      if (raced) {
        const balance = await getAccountBalance(db, input.userId);
        const activeAfter = await getActiveProRow(db, input.userId, input.nowIso);
        return {
          status: "duplicate",
          kind: null,
          balanceBefore: balance,
          balanceAfter: balance,
          subscriptionId: activeAfter ? Number(activeAfter.id) : null,
          userId: input.userId,
          expiresAt: activeAfter?.expires_at ?? null,
          previousExpiresAt: activeAfter?.expires_at ?? null,
        };
      }
      throw error;
    }
  }

  throw new Error("Could not charge Pro subscription because the balance changed concurrently");
}

export async function listDueForReminder(
  db: D1DatabaseLike,
  nowIso: string,
): Promise<SubscriptionWithUser[]> {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid ISO timestamp: ${nowIso}`);
  const windowEnd = new Date(nowMs + PRO_REMINDER_WINDOW_MS).toISOString();
  const rows = await db
    .prepare(
      `SELECT s.id, s.user_id, s.started_at, s.expires_at, u.telegram_user_id
       FROM subscriptions s
       JOIN users u ON u.id = s.user_id
       WHERE s.plan = 'pro' AND s.status = 'active'
         AND s.expires_at > ? AND s.expires_at <= ?
       ORDER BY s.expires_at ASC`,
    )
    .bind(nowIso, windowEnd)
    .all<{
      id: number;
      user_id: number;
      started_at: string;
      expires_at: string;
      telegram_user_id: number;
    }>();

  return rows.results.map((row) => ({
    id: Number(row.id),
    userId: Number(row.user_id),
    telegramUserId: Number(row.telegram_user_id),
    startedAt: row.started_at,
    expiresAt: row.expires_at,
  }));
}

/** Returns true only the first time this reminder for this subscription/period is claimed. */
export async function claimExpiryReminder(
  db: D1DatabaseLike,
  subscriptionId: number,
  periodEnd: string,
  nowIso: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO subscription_reminders (subscription_id, kind, period_end, sent_at)
       VALUES (?, 'expiry_2d', ?, ?)
       ON CONFLICT(subscription_id, kind, period_end) DO NOTHING`,
    )
    .bind(subscriptionId, periodEnd, nowIso)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function listExpiredSubscriptions(
  db: D1DatabaseLike,
  nowIso: string,
): Promise<SubscriptionWithUser[]> {
  const rows = await db
    .prepare(
      `SELECT s.id, s.user_id, s.started_at, s.expires_at, u.telegram_user_id
       FROM subscriptions s
       JOIN users u ON u.id = s.user_id
       WHERE s.plan = 'pro' AND s.status = 'active' AND s.expires_at <= ?
       ORDER BY s.expires_at ASC`,
    )
    .bind(nowIso)
    .all<{
      id: number;
      user_id: number;
      started_at: string;
      expires_at: string;
      telegram_user_id: number;
    }>();

  return rows.results.map((row) => ({
    id: Number(row.id),
    userId: Number(row.user_id),
    telegramUserId: Number(row.telegram_user_id),
    startedAt: row.started_at,
    expiresAt: row.expires_at,
  }));
}

/**
 * Auto-renews an expired Pro subscription when balance >= 10 USDT.
 * Deducts 10 USDT, starts a fresh 30-day period from `nowIso`, or marks it expired
 * when the balance is insufficient. Idempotent per (subscription, old expiry).
 */
export async function renewExpiredPro(
  db: D1DatabaseLike,
  subscription: SubscriptionWithUser,
  nowIso: string,
): Promise<ProChargeResult> {
  const key = `renewal:${subscription.id}:${subscription.expiresAt}`;
  const amountText = PRO_PRICE_RAW.toString();
  const baseResult = {
    userId: subscription.userId,
    previousExpiresAt: subscription.expiresAt,
  };

  for (let attempt = 0; attempt < 6; attempt += 1) {
    await ensureAccountBalance(db, subscription.userId, nowIso);

    const existingEntry = await db
      .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
      .bind(key)
      .first<{ id: number }>();
    if (existingEntry) {
      const balance = await getAccountBalance(db, subscription.userId);
      return {
        ...baseResult,
        status: "duplicate",
        kind: null,
        balanceBefore: balance,
        balanceAfter: balance,
        subscriptionId: subscription.id,
        expiresAt: null,
      };
    }

    const balanceRow = await db
      .prepare("SELECT balance_raw FROM account_balances WHERE user_id = ?")
      .bind(subscription.userId)
      .first<{ balance_raw: string }>();
    if (!balanceRow) continue;
    const balanceBefore = parseRawAmount(balanceRow.balance_raw, "account_balances.balance_raw");
    if (balanceBefore < PRO_PRICE_RAW) {
      await db
        .prepare(
          `UPDATE subscriptions SET status = 'expired', updated_at = ?
           WHERE id = ? AND status = 'active' AND expires_at <= ?`,
        )
        .bind(nowIso, subscription.id, nowIso)
        .run();
      return {
        ...baseResult,
        status: "insufficient_funds",
        kind: null,
        balanceBefore,
        balanceAfter: balanceBefore,
        subscriptionId: subscription.id,
        expiresAt: null,
      };
    }

    const newExpiresAt = addDaysIso(nowIso, PRO_DURATION_DAYS);
    const balanceAfterText = (balanceBefore - PRO_PRICE_RAW).toString();

    try {
      const results = await db.batch([
        db
          .prepare(
            `UPDATE account_balances
             SET balance_raw = ?, updated_at = ?
             WHERE user_id = ? AND balance_raw = ?`,
          )
          .bind(balanceAfterText, nowIso, subscription.userId, balanceRow.balance_raw),
        db
          .prepare(
            `INSERT INTO ledger_entries
               (user_id, entry_type, direction, amount_raw, balance_after_raw,
                deposit_id, subscription_id, idempotency_key, memo, created_at)
             SELECT ?, 'subscription', 'debit', ?, ?, NULL, ?, ?, 'pro_renewal', ?
             WHERE (SELECT balance_raw FROM account_balances WHERE user_id = ?) = ?`,
          )
          .bind(
            subscription.userId,
            amountText,
            balanceAfterText,
            subscription.id,
            key,
            nowIso,
            subscription.userId,
            balanceAfterText,
          ),
        db
          .prepare(
            `UPDATE subscriptions
             SET status = 'active', started_at = ?, expires_at = ?, updated_at = ?
             WHERE id = ?
               AND EXISTS (SELECT 1 FROM ledger_entries WHERE idempotency_key = ?)`,
          )
          .bind(nowIso, newExpiresAt, nowIso, subscription.id, key),
      ]);

      const changed = (results[0]?.meta?.changes ?? 0) === 1;
      const logged = (results[1]?.meta?.changes ?? 0) === 1;
      const updated = (results[2]?.meta?.changes ?? 0) === 1;
      if (changed && logged && updated) {
        return {
          ...baseResult,
          status: "charged",
          kind: "renewed",
          balanceBefore,
          balanceAfter: balanceBefore - PRO_PRICE_RAW,
          subscriptionId: subscription.id,
          expiresAt: newExpiresAt,
        };
      }
    } catch (error) {
      const raced = await db
        .prepare("SELECT id FROM ledger_entries WHERE idempotency_key = ?")
        .bind(key)
        .first<{ id: number }>();
      if (raced) {
        const balance = await getAccountBalance(db, subscription.userId);
        return {
          ...baseResult,
          status: "duplicate",
          kind: null,
          balanceBefore: balance,
          balanceAfter: balance,
          subscriptionId: subscription.id,
          expiresAt: null,
        };
      }
      throw error;
    }
  }

  throw new Error("Could not renew Pro subscription because the balance changed concurrently");
}
