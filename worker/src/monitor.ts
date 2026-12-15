import type { D1DatabaseLike } from "../../shared/d1.ts";
import {
  DEFAULT_BSC_RPC_URLS,
  USDT_BEP20_ADDRESS,
} from "../../payments/bep20.ts";
import {
  DEFAULT_LOOKBACK_BLOCKS,
  MIN_DEPOSIT_CONFIRMATIONS,
  scanIncomingUsdtTransfers,
  type IncomingTransfer,
} from "../../payments/transfers.ts";
import type { Env } from "./env.ts";
import { formatUtcTimestamp } from "./html.ts";
import {
  PRO_PRICE_RAW,
  activateOrExtendProOnDeposit,
  applyLedgerEntry,
  claimExpiryReminder,
  formatUsdtAmount,
  getAccountBalance,
  listDueForReminder,
  listExpiredSubscriptions,
  renewExpiredPro,
  type ProChargeResult,
} from "./ledger.ts";
import type { SendMessagePayload, TelegramSender } from "./telegram.ts";

/**
 * Day 4 deposit monitor + Pro subscription lifecycle.
 *
 * Runs from the Worker cron trigger (or directly from tests):
 * 1. Reads all registered deposit_addresses.
 * 2. Scans finalized incoming official-USDT Transfer logs (>= 10 confirmations) with RPC failover.
 * 3. Records each deposit once under UNIQUE(chain_id, tx_hash, log_index), credits the BigInt ledger.
 * 4. Activates/extends Pro for 10 USDT when balance allows, or notifies the shortfall.
 * 5. Sends day-28 reminders and auto-renews expired Pro subscriptions when balance >= 10 USDT.
 */

export const MONITOR_CURSOR_KEY = "bsc_finalized_block";

export interface MonitorDeps {
  db: D1DatabaseLike;
  env: Env;
  telegram?: TelegramSender;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  lookbackBlocks?: number;
  logChunkBlocks?: number;
  timeoutMs?: number;
}

export interface MonitorSummary {
  scannedTransfers: number;
  newDeposits: number;
  duplicateDeposits: number;
  creditsApplied: number;
  proActivated: number;
  proExtended: number;
  shortfallNotices: number;
  remindersSent: number;
  renewalsCharged: number;
  subscriptionsExpired: number;
  rpcHost: string | null;
  failedEndpoints: string[];
  nextCursor: string | null;
}

interface MonitoredAddress {
  depositAddressId: number;
  userId: number;
  telegramUserId: number;
  address: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resolveRpcUrls(env: Env): string[] {
  const configured = env.BSC_RPC_URLS?.trim();
  if (configured) {
    const urls = configured.split(",").map((url) => url.trim()).filter(Boolean);
    if (urls.length > 0) return urls;
  }
  return [...DEFAULT_BSC_RPC_URLS];
}

function resolveLookbackBlocks(env: Env): number {
  const raw = env.DEPOSIT_LOOKBACK_BLOCKS?.trim();
  if (!raw) return DEFAULT_LOOKBACK_BLOCKS;
  if (!/^\d+$/.test(raw)) return DEFAULT_LOOKBACK_BLOCKS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_LOOKBACK_BLOCKS;
}

async function sendTelegram(
  telegram: TelegramSender | undefined,
  payload: Omit<SendMessagePayload, "chat_id"> & { chat_id: number },
): Promise<boolean> {
  if (!telegram) return false;
  try {
    await telegram.sendMessage({ ...payload, chat_id: payload.chat_id });
    return true;
  } catch (error) {
    console.error("Telegram notification failed:", errorMessage(error));
    return false;
  }
}

async function getMonitorCursor(db: D1DatabaseLike): Promise<bigint | null> {
  const row = await db
    .prepare("SELECT value FROM monitor_state WHERE key = ?")
    .bind(MONITOR_CURSOR_KEY)
    .first<{ value: string }>();
  if (!row) return null;
  if (!/^\d+$/.test(row.value)) {
    throw new Error("Corrupt monitor_state cursor value");
  }
  return BigInt(row.value);
}

async function setMonitorCursor(
  db: D1DatabaseLike,
  cursor: bigint,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO monitor_state (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(MONITOR_CURSOR_KEY, cursor.toString(), nowIso)
    .run();
}

export function partialDepositMessage(depositRaw: bigint, balanceRaw: bigint): string {
  const addRaw = PRO_PRICE_RAW > balanceRaw ? PRO_PRICE_RAW - balanceRaw : 0n;
  return `وصل ${formatUsdtAmount(depositRaw)} USDT؛ رصيدك الحالي ${formatUsdtAmount(balanceRaw)}، أضف ${formatUsdtAmount(addRaw)} للتفعيل`;
}

export function activationMessage(charge: ProChargeResult): string {
  const expires = formatUtcTimestamp(charge.expiresAt);
  const remaining = formatUsdtAmount(charge.balanceAfter);
  if (charge.kind === "extended") {
    return [
      "🔄 <b>تم تمديد اشتراك Pro!</b>",
      "",
      "تم خصم <b>10 USDT</b> من رصيدك وتمديد اشتراك Pro لمدة 30 يومًا إضافية.",
      `📅 تاريخ الانتهاء الجديد: ${expires}`,
      `💼 رصيدك المتبقي: ${remaining} USDT`,
      "",
      "استخدم /link @channel لربط قناتك بMedia Kit بدون علامة مائية.",
    ].join("\n");
  }
  return [
    "🎉 <b>تم تفعيل اشتراك Pro!</b>",
    "",
    "تم خصم <b>10 USDT</b> من رصيدك وتفعيل Pro لمدة 30 يومًا.",
    `📅 تاريخ الانتهاء: ${expires}`,
    `💼 رصيدك المتبقي: ${remaining} USDT`,
    "",
    "استخدم /link @channel لربط قناتك بMedia Kit بدون علامة مائية.",
  ].join("\n");
}

export function renewalMessage(charge: ProChargeResult): string {
  return [
    "🔄 <b>تم تجديد اشتراك Pro تلقائيًا!</b>",
    "",
    "تم خصم <b>10 USDT</b> من رصيدك لتجديد Pro لمدة 30 يومًا.",
    `📅 تاريخ الانتهاء الجديد: ${formatUtcTimestamp(charge.expiresAt)}`,
    `💼 رصيدك المتبقي: ${formatUsdtAmount(charge.balanceAfter)} USDT`,
  ].join("\n");
}

export function expiryReminderMessage(expiresAt: string, balanceRaw: bigint): string {
  const lines = [
    "⏰ <b>تذكير: اشتراك Pro ينتهي خلال يومين</b>",
    "",
    `📅 تاريخ الانتهاء: ${formatUtcTimestamp(expiresAt)}`,
    `💼 رصيدك الحالي: ${formatUsdtAmount(balanceRaw)} USDT`,
  ];
  if (balanceRaw >= PRO_PRICE_RAW) {
    lines.push("✅ رصيدك كافٍ للتجديد التلقائي عند الاستحقاق.");
  } else {
    lines.push(
      `أضف ${formatUsdtAmount(PRO_PRICE_RAW - balanceRaw)} USDT قبل الاستحقاق لضمان التجديد التلقائي.`,
    );
  }
  return lines.join("\n");
}

async function processTransfer(
  deps: {
    db: D1DatabaseLike;
    telegram?: TelegramSender;
    nowIso: string;
    summary: MonitorSummary;
  },
  transfer: IncomingTransfer,
  recipient: MonitoredAddress,
): Promise<void> {
  const { db, telegram, nowIso, summary } = deps;
  const blockNumber = Number(transfer.blockNumber);
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new Error("Transfer block number exceeds safe integer range");
  }

  const inserted = await db
    .prepare(
      `INSERT INTO deposits
         (chain_id, tx_hash, log_index, contract_address, from_address, to_address,
          deposit_address_id, user_id, amount_raw, block_number, block_hash,
          confirmations, finalized, credited_at, created_at)
       VALUES (56, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)
       ON CONFLICT(chain_id, tx_hash, log_index) DO NOTHING`,
    )
    .bind(
      transfer.txHash,
      transfer.logIndex,
      USDT_BEP20_ADDRESS,
      transfer.fromAddress,
      recipient.address,
      recipient.depositAddressId,
      recipient.userId,
      transfer.amountRaw.toString(),
      blockNumber,
      transfer.blockHash,
      transfer.confirmations,
      nowIso,
    )
    .run();

  const depositRow = await db
    .prepare(
      `SELECT id, user_id, credited_at
       FROM deposits
       WHERE chain_id = 56 AND tx_hash = ? AND log_index = ?`,
    )
    .bind(transfer.txHash, transfer.logIndex)
    .first<{ id: number; user_id: number | null; credited_at: string | null }>();
  if (!depositRow) throw new Error("Failed to read deposit after insert");

  const insertedNow = (inserted.meta?.changes ?? 0) > 0;
  if (insertedNow) summary.newDeposits += 1;

  if (depositRow.credited_at !== null) {
    if (!insertedNow) summary.duplicateDeposits += 1;
    return;
  }

  const depositId = Number(depositRow.id);
  const userId = Number(depositRow.user_id ?? recipient.userId);
  const creditKey = `deposit:56:${transfer.txHash}:${transfer.logIndex}`;

  const credit = await applyLedgerEntry(db, {
    userId,
    entryType: "deposit",
    direction: "credit",
    amountRaw: transfer.amountRaw,
    depositId,
    idempotencyKey: creditKey,
    memo: `finalized USDT deposit ${transfer.txHash.slice(0, 12)}… log ${transfer.logIndex}`,
    nowIso,
  });

  if (credit.status !== "applied" && credit.status !== "duplicate") {
    throw new Error("Unexpected ledger result while crediting a deposit");
  }
  if (credit.status === "applied") summary.creditsApplied += 1;

  // Always attempt the idempotent Pro charge for this deposit before marking it processed.
  // A crash between crediting and activation is therefore recovered on the next run;
  // an already-charged deposit returns "duplicate" and is never charged twice.
  const charge = await activateOrExtendProOnDeposit(db, {
    userId,
    depositId,
    nowIso,
  });
  if (charge.status === "charged") {
    if (charge.kind === "extended") summary.proExtended += 1;
    else summary.proActivated += 1;
    await sendTelegram(telegram, {
      chat_id: recipient.telegramUserId,
      text: activationMessage(charge),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  } else if (charge.status === "insufficient_funds") {
    summary.shortfallNotices += 1;
    await sendTelegram(telegram, {
      chat_id: recipient.telegramUserId,
      text: partialDepositMessage(transfer.amountRaw, charge.balanceAfter),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }

  await db
    .prepare("UPDATE deposits SET credited_at = ? WHERE id = ? AND credited_at IS NULL")
    .bind(nowIso, depositId)
    .run();
}

async function processRemindersAndRenewals(
  deps: {
    db: D1DatabaseLike;
    telegram?: TelegramSender;
    nowIso: string;
    summary: MonitorSummary;
  },
): Promise<void> {
  const { db, telegram, nowIso, summary } = deps;

  const dueReminders = await listDueForReminder(db, nowIso);
  for (const subscription of dueReminders) {
    const claimed = await claimExpiryReminder(db, subscription.id, subscription.expiresAt, nowIso);
    if (!claimed) continue;
    const balance = await getAccountBalance(db, subscription.userId);
    summary.remindersSent += 1;
    await sendTelegram(telegram, {
      chat_id: subscription.telegramUserId,
      text: expiryReminderMessage(subscription.expiresAt, balance),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }

  const expired = await listExpiredSubscriptions(db, nowIso);
  for (const subscription of expired) {
    const result = await renewExpiredPro(db, subscription, nowIso);
    if (result.status === "charged") {
      summary.renewalsCharged += 1;
      await sendTelegram(telegram, {
        chat_id: subscription.telegramUserId,
        text: renewalMessage(result),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    } else if (result.status === "insufficient_funds") {
      summary.subscriptionsExpired += 1;
    }
  }
}

export async function runDepositMonitor(deps: MonitorDeps): Promise<MonitorSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const { db, env } = deps;

  const summary: MonitorSummary = {
    scannedTransfers: 0,
    newDeposits: 0,
    duplicateDeposits: 0,
    creditsApplied: 0,
    proActivated: 0,
    proExtended: 0,
    shortfallNotices: 0,
    remindersSent: 0,
    renewalsCharged: 0,
    subscriptionsExpired: 0,
    rpcHost: null,
    failedEndpoints: [],
    nextCursor: null,
  };

  const addressRows = await db
    .prepare(
      `SELECT da.id AS deposit_address_id, da.user_id, da.address, u.telegram_user_id
       FROM deposit_addresses da
       JOIN users u ON u.id = da.user_id
       ORDER BY da.id ASC`,
    )
    .all<{
      deposit_address_id: number;
      user_id: number;
      address: string;
      telegram_user_id: number;
    }>();

  const monitored: MonitoredAddress[] = addressRows.results.map((row) => ({
    depositAddressId: Number(row.deposit_address_id),
    userId: Number(row.user_id),
    telegramUserId: Number(row.telegram_user_id),
    address: row.address,
  }));
  const byLowerAddress = new Map(monitored.map((item) => [item.address.toLowerCase(), item]));

  if (monitored.length > 0) {
    const cursor = await getMonitorCursor(db);
    const scan = await scanIncomingUsdtTransfers({
      rpcUrls: resolveRpcUrls(env),
      addresses: monitored.map((item) => item.address),
      startFromBlock: cursor === null ? null : cursor + 1n,
      lookbackBlocks: deps.lookbackBlocks ?? resolveLookbackBlocks(env),
      logChunkBlocks: deps.logChunkBlocks,
      timeoutMs: deps.timeoutMs,
      fetchImpl: deps.fetchImpl,
    });

    summary.rpcHost = scan.rpcHost;
    summary.failedEndpoints = scan.failedEndpoints;
    summary.scannedTransfers = scan.transfers.length;
    summary.nextCursor = scan.nextCursor === null ? null : scan.nextCursor.toString();

    if (scan.failedEndpoints.length > 0) {
      console.warn("Deposit monitor RPC failover:", scan.failedEndpoints.join(" | "));
    }

    for (const transfer of scan.transfers) {
      if (transfer.confirmations < MIN_DEPOSIT_CONFIRMATIONS) continue;
      const recipient = byLowerAddress.get(transfer.toAddress);
      if (!recipient) continue;
      await processTransfer({ db, telegram: deps.telegram, nowIso, summary }, transfer, recipient);
    }

    if (scan.nextCursor !== null) {
      await setMonitorCursor(db, scan.nextCursor, nowIso);
    }
  }

  await processRemindersAndRenewals({
    db,
    telegram: deps.telegram,
    nowIso,
    summary,
  });

  return summary;
}
