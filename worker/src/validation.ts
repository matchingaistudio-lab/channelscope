import type { D1DatabaseLike } from "../../shared/d1.ts";

/**
 * ChannelScope — 10-day dual validation storage (Day 6).
 *
 * Tracks demand for two candidate models without taking payments or custody:
 *   1) verified sponsorship marketplace for advertisers (`advertiser` leads)
 *   2) USDT subscription SaaS for channel owners (`owner` leads)
 * plus automated ownership verification (`claim` leads).
 *
 * No message content, IP addresses, or payment secrets are stored here.
 */

export type ValidationFlow = "ads" | "monetize" | "claim";
export type ValidationLeadType = "advertiser" | "owner" | "claim";
export type ValidationLeadStatus = "new" | "qualified" | "pending" | "verified" | "rejected";

export const VALIDATION_EVENT_NAMES = [
  "ads_view",
  "monetize_view",
  "cta_click",
  "bot_start",
  "flow_started",
  "lead_completed",
  "claim_code_issued",
  "claim_verified",
] as const;

export type ValidationEventName = (typeof VALIDATION_EVENT_NAMES)[number];

export const PAGE_EVENT_NAMES = ["ads_view", "monetize_view", "cta_click"] as const;
export type PageEventName = (typeof PAGE_EVENT_NAMES)[number];

export interface AdvertiserBudgetTier {
  id: string;
  label: string;
  qualified: boolean;
}

export const ADVERTISER_BUDGETS: readonly AdvertiserBudgetTier[] = [
  { id: "lt100", label: "أقل من $100", qualified: false },
  { id: "100_300", label: "$100 – $300", qualified: true },
  { id: "300_1000", label: "$300 – $1,000", qualified: true },
  { id: "gt1000", label: "أكثر من $1,000", qualified: true },
];

export interface OwnerPaidOption {
  id: string;
  label: string;
  currentlyPaid: boolean;
  interested: boolean;
}

export const OWNER_PAID_OPTIONS: readonly OwnerPaidOption[] = [
  { id: "yes", label: "نعم، أبيع اشتراكًا مدفوعًا حاليًا", currentlyPaid: true, interested: true },
  { id: "no_interested", label: "لا، لكنني مهتم بإطلاق اشتراك", currentlyPaid: false, interested: true },
  { id: "maybe", label: "لا، أفكر بالأمر فقط", currentlyPaid: false, interested: false },
];

export interface OwnerPriceTier {
  id: string;
  label: string;
}

export const OWNER_PRICE_TIERS: readonly OwnerPriceTier[] = [
  { id: "lt10", label: "أقل من $10 شهريًا" },
  { id: "10_25", label: "$10 – $25 شهريًا" },
  { id: "25_50", label: "$25 – $50 شهريًا" },
  { id: "gt50", label: "أكثر من $50 شهريًا" },
];

export interface ValidationSession {
  telegramUserId: number;
  flow: ValidationFlow;
  step: string;
  answers: Record<string, unknown>;
  source: string | null;
  channelUsername: string | null;
  verificationCode: string | null;
  updatedAt: string;
}

export interface ChannelOption {
  username: string;
  title: string;
  subscribers: number;
}

function cleanShort(value: string, maxLength: number): string {
  // Remove control characters and collapse whitespace; cap stored/tracked text.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function parseAnswers(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupt session/lead answers are treated as empty; never crash the bot.
  }
  return {};
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function isValidationEventName(value: string): value is ValidationEventName {
  return (VALIDATION_EVENT_NAMES as readonly string[]).includes(value);
}

export function isPageEventName(value: string): value is PageEventName {
  return (PAGE_EVENT_NAMES as readonly string[]).includes(value);
}

export async function recordValidationEvent(
  db: D1DatabaseLike,
  input: {
    eventName: ValidationEventName;
    page?: string | null;
    source?: string | null;
    telegramUserId?: number | null;
    metadata?: Record<string, unknown> | null;
  },
  nowIso = new Date().toISOString(),
): Promise<void> {
  const page = input.page ? cleanShort(input.page, 120) : null;
  const source = input.source ? cleanShort(input.source, 80) : null;
  const telegramUserId =
    typeof input.telegramUserId === "number" && Number.isSafeInteger(input.telegramUserId) && input.telegramUserId > 0
      ? input.telegramUserId
      : null;
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

  await db
    .prepare(
      `INSERT INTO validation_events
         (event_name, page, source, telegram_user_id, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(input.eventName, page, source, telegramUserId, metadataJson, nowIso)
    .run();
}

export async function getValidationSession(
  db: D1DatabaseLike,
  telegramUserId: number,
): Promise<ValidationSession | null> {
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return null;
  const row = await db
    .prepare(
      `SELECT telegram_user_id, flow, step, answers_json, source, channel_username, verification_code, updated_at
       FROM validation_sessions
       WHERE telegram_user_id = ?`,
    )
    .bind(telegramUserId)
    .first<Record<string, unknown>>();
  if (!row) return null;
  const flow = String(row.flow);
  if (flow !== "ads" && flow !== "monetize" && flow !== "claim") return null;
  return {
    telegramUserId: Number(row.telegram_user_id),
    flow,
    step: String(row.step),
    answers: parseAnswers(row.answers_json),
    source: asStringOrNull(row.source),
    channelUsername: asStringOrNull(row.channel_username),
    verificationCode: asStringOrNull(row.verification_code),
    updatedAt: String(row.updated_at),
  };
}

export async function saveValidationSession(
  db: D1DatabaseLike,
  session: Omit<ValidationSession, "updatedAt">,
  nowIso = new Date().toISOString(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO validation_sessions
         (telegram_user_id, flow, step, answers_json, source, channel_username, verification_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(telegram_user_id) DO UPDATE SET
         flow = excluded.flow,
         step = excluded.step,
         answers_json = excluded.answers_json,
         source = excluded.source,
         channel_username = excluded.channel_username,
         verification_code = excluded.verification_code,
         updated_at = excluded.updated_at`,
    )
    .bind(
      session.telegramUserId,
      session.flow,
      session.step,
      JSON.stringify(session.answers ?? {}),
      session.source ? cleanShort(session.source, 80) : null,
      session.channelUsername,
      session.verificationCode,
      nowIso,
    )
    .run();
}

export async function clearValidationSession(db: D1DatabaseLike, telegramUserId: number): Promise<void> {
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return;
  await db.prepare("DELETE FROM validation_sessions WHERE telegram_user_id = ?").bind(telegramUserId).run();
}

export async function insertValidationLead(
  db: D1DatabaseLike,
  input: {
    leadType: ValidationLeadType;
    telegramUserId: number;
    telegramUsername?: string | null;
    channelUsername?: string | null;
    source?: string | null;
    status: ValidationLeadStatus;
    answers: Record<string, unknown>;
    summary: string;
  },
  nowIso = new Date().toISOString(),
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO validation_leads
         (lead_type, telegram_user_id, telegram_username, channel_username, source, status,
          answers_json, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.leadType,
      input.telegramUserId,
      input.telegramUsername ? cleanShort(input.telegramUsername, 64) : null,
      input.channelUsername,
      input.source ? cleanShort(input.source, 80) : null,
      input.status,
      JSON.stringify(input.answers),
      cleanShort(input.summary, 600),
      nowIso,
      nowIso,
    )
    .run();

  const insertedId = Number(result.meta?.last_row_id ?? 0);
  if (Number.isSafeInteger(insertedId) && insertedId > 0) return insertedId;
  const row = await db.prepare("SELECT last_insert_rowid() AS id").first<{ id: number }>();
  return Number(row?.id ?? 0);
}

export async function markPendingClaimVerified(
  db: D1DatabaseLike,
  input: { telegramUserId: number; channelUsername: string; code: string },
  nowIso = new Date().toISOString(),
): Promise<number> {
  // The verification code is stored both in the session and in the pending lead's answers.
  const result = await db
    .prepare(
      `UPDATE validation_leads
       SET status = 'verified', verified_at = ?, updated_at = ?
       WHERE lead_type = 'claim'
         AND telegram_user_id = ?
         AND channel_username = ?
         AND status = 'pending'
         AND answers_json LIKE ?`,
    )
    .bind(nowIso, nowIso, input.telegramUserId, input.channelUsername, `%${input.code}%`)
    .run();
  return result.meta?.changes ?? 0;
}

export async function getTopChannelOptions(db: D1DatabaseLike, limit = 6): Promise<ChannelOption[]> {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 10 ? limit : 6;
  const rows = await db
    .prepare(
      `SELECT c.username, s.title, s.subscribers
       FROM channels c
       JOIN snapshots s ON s.channel_id = c.id
       WHERE c.opted_out_at IS NULL
         AND s.gate_verdict = 'PASS'
         AND s.subscribers IS NOT NULL
         AND s.id = (
           SELECT s2.id
           FROM snapshots s2
           WHERE s2.channel_id = c.id AND s2.gate_verdict = 'PASS'
           ORDER BY s2.captured_at DESC, s2.id DESC
           LIMIT 1
         )
       ORDER BY s.subscribers DESC, c.username ASC
       LIMIT ?`,
    )
    .bind(safeLimit)
    .all<Record<string, unknown>>();

  const options: ChannelOption[] = [];
  for (const row of rows.results) {
    const username = typeof row.username === "string" ? row.username : "";
    const subscribers = typeof row.subscribers === "number" && Number.isFinite(row.subscribers) ? row.subscribers : 0;
    if (!username) continue;
    options.push({
      username,
      title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : username,
      subscribers,
    });
  }
  return options;
}

export async function isChannelVerified(db: D1DatabaseLike, username: string): Promise<boolean> {
  const normalized = username.trim().toLowerCase();
  if (!normalized) return false;
  const row = await db
    .prepare(
      `SELECT 1 AS ok
       FROM validation_leads
       WHERE lead_type = 'claim'
         AND status = 'verified'
         AND lower(channel_username) = ?
       LIMIT 1`,
    )
    .bind(normalized)
    .first<{ ok: number }>();
  return Boolean(row);
}

export async function getTrackedChannelSubscribers(
  db: D1DatabaseLike,
  username: string,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT s.subscribers
       FROM channels c
       JOIN snapshots s ON s.channel_id = c.id
       WHERE c.username = ?
         AND c.opted_out_at IS NULL
         AND s.gate_verdict = 'PASS'
       ORDER BY s.captured_at DESC, s.id DESC
       LIMIT 1`,
    )
    .bind(username)
    .first<{ subscribers: number | null }>();
  if (!row || row.subscribers === null || row.subscribers === undefined) return null;
  const value = Number(row.subscribers);
  return Number.isFinite(value) ? value : null;
}
