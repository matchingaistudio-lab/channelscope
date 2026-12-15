import type { D1DatabaseLike } from "../../shared/d1.ts";
import { assertWatchOnlyXpub, deriveBep20AddressAt } from "../../payments/bep20.ts";

/**
 * D1 repository for ChannelScope (Worker + tests).
 * All amounts stay out of SQLite numeric types: deposits.amount_raw is uint256 TEXT.
 */

export interface TelegramUserProfile {
  id: number;
  username?: string | null;
  first_name?: string | null;
  language_code?: string | null;
}

export interface StoredDepositAddress {
  address: string;
  derivationIndex: number;
  derivationPath: string;
  created: boolean;
}

export interface ParsedPostLike {
  postId: string | null;
  datetime: string | null;
  viewsRaw: string | null;
  views: number | null;
  textLength: number;
  hasText: boolean;
  hasArabic: boolean;
}

export interface SaveSnapshotInput {
  username: string;
  title: string;
  subscribers: number | null;
  subscribersRaw: string | null;
  posts: ParsedPostLike[];
  capturedAt: string;
  runId: string;
  source?: "t.me/s" | "api" | "manual";
  gateVerdict?: "PASS" | "FAIL" | null;
}

export interface StoredPost {
  postId: string;
  postedAt: string | null;
  views: number | null;
  viewsRaw: string | null;
  textLength: number;
  hasText: boolean;
  hasArabic: boolean;
}

export interface ChannelSnapshotData {
  channel: {
    id: number;
    username: string;
    optedOutAt: string | null;
  };
  snapshot: {
    id: number;
    capturedAt: string;
    source: string;
    title: string;
    subscribers: number | null;
    subscribersRaw: string | null;
    postsCount: number;
    viewsCovered: number;
    gateVerdict: string | null;
  };
  stats: {
    viewsCount: number;
    avgViews: number | null;
    latestPostAt: string | null;
    textPosts: number;
    arabicPosts: number;
    viewsCoverageRate: number;
  };
  posts: StoredPost[];
}

const USERNAME_RE = /^[a-z0-9_]{5,32}$/;

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function telegramMessageId(postId: string): number | null {
  const match = postId.match(/^[^/]+\/(\d+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function upsertUser(
  db: D1DatabaseLike,
  user: TelegramUserProfile,
  nowIso = new Date().toISOString(),
): Promise<number> {
  if (!Number.isSafeInteger(user.id) || user.id <= 0) {
    throw new Error("Invalid Telegram user id");
  }

  await db
    .prepare(
      `INSERT INTO users (telegram_user_id, username, first_name, language_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(telegram_user_id) DO UPDATE SET
         username = excluded.username,
         first_name = excluded.first_name,
         language_code = excluded.language_code,
         updated_at = excluded.updated_at`,
    )
    .bind(
      user.id,
      user.username ?? null,
      user.first_name ?? null,
      user.language_code ?? null,
      nowIso,
      nowIso,
    )
    .run();

  const row = await db
    .prepare("SELECT id FROM users WHERE telegram_user_id = ?")
    .bind(user.id)
    .first<{ id: number }>();
  if (!row) throw new Error("Failed to upsert Telegram user");
  return Number(row.id);
}

/**
 * Returns the user's permanent BEP20 deposit address, allocating the next unused
 * derivation index atomically via unique constraints when the user has none yet.
 * The xpub is watch-only; no private key material is ever involved.
 */
export async function getOrCreateDepositAddress(
  db: D1DatabaseLike,
  xpub: string,
  user: TelegramUserProfile,
  nowIso = new Date().toISOString(),
): Promise<StoredDepositAddress> {
  assertWatchOnlyXpub(xpub); // Fail fast: never create a user row for invalid key material.
  const userId = await upsertUser(db, user, nowIso);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existing = await db
      .prepare(
        "SELECT address, derivation_index, derivation_path FROM deposit_addresses WHERE user_id = ?",
      )
      .bind(userId)
      .first<{ address: string; derivation_index: number; derivation_path: string }>();

    if (existing) {
      return {
        address: existing.address,
        derivationIndex: Number(existing.derivation_index),
        derivationPath: existing.derivation_path,
        created: false,
      };
    }

    const maxRow = await db
      .prepare("SELECT COALESCE(MAX(derivation_index), -1) AS max_index FROM deposit_addresses")
      .first<{ max_index: number }>();
    const nextIndex = Number(maxRow?.max_index ?? -1) + 1;
    const derived = deriveBep20AddressAt(xpub, nextIndex);

    // ON CONFLICT DO NOTHING (no target) absorbs races on user_id, address, or index;
    // the next loop iteration either returns the user's address or allocates a newer index.
    const inserted = await db
      .prepare(
        `INSERT INTO deposit_addresses (user_id, chain_id, address, derivation_index, derivation_path, created_at)
         VALUES (?, 56, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(userId, derived.address, derived.index, derived.fullPath, nowIso)
      .run();

    if ((inserted.meta?.changes ?? 0) > 0) {
      return {
        address: derived.address,
        derivationIndex: derived.index,
        derivationPath: derived.fullPath,
        created: true,
      };
    }
  }

  throw new Error("Could not allocate a unique deposit address after 5 attempts");
}

export async function saveChannelSnapshot(
  db: D1DatabaseLike,
  input: SaveSnapshotInput,
): Promise<{ channelId: number; snapshotId: number; postsCount: number }> {
  const username = input.username.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    throw new Error("Invalid normalized channel username");
  }

  const title = input.title.trim() || username;
  const posts = input.posts.filter((post): post is ParsedPostLike & { postId: string } => post.postId !== null);
  const viewsCovered = posts.filter((post) => post.views !== null).length;
  const source = input.source ?? "t.me/s";
  const gateVerdict = input.gateVerdict ?? null;

  await db
    .prepare(
      `INSERT INTO channels (username, title, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(username) DO UPDATE SET
         title = excluded.title,
         updated_at = excluded.updated_at`,
    )
    .bind(username, title, input.capturedAt, input.capturedAt)
    .run();

  const channelRow = await db
    .prepare("SELECT id FROM channels WHERE username = ?")
    .bind(username)
    .first<{ id: number }>();
  if (!channelRow) throw new Error("Failed to upsert channel");
  const channelId = Number(channelRow.id);

  await db
    .prepare(
      `INSERT INTO snapshots
         (channel_id, run_id, captured_at, source, title, subscribers, subscribers_raw, posts_count, views_covered, gate_verdict, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, channel_id) DO NOTHING`,
    )
    .bind(
      channelId,
      input.runId,
      input.capturedAt,
      source,
      title,
      input.subscribers,
      input.subscribersRaw,
      posts.length,
      viewsCovered,
      gateVerdict,
      input.capturedAt,
    )
    .run();

  const snapshotRow = await db
    .prepare("SELECT id FROM snapshots WHERE run_id = ? AND channel_id = ?")
    .bind(input.runId, channelId)
    .first<{ id: number }>();
  if (!snapshotRow) throw new Error("Failed to load snapshot after insert");
  const snapshotId = Number(snapshotRow.id);

  const insertPostSql = `INSERT INTO posts
      (snapshot_id, channel_id, post_id, telegram_message_id, posted_at, views, views_raw, text_length, has_text, has_arabic, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(snapshot_id, post_id) DO NOTHING`;

  const statements = posts.map((post) =>
    db
      .prepare(insertPostSql)
      .bind(
        snapshotId,
        channelId,
        post.postId,
        telegramMessageId(post.postId),
        post.datetime,
        post.views,
        post.viewsRaw,
        post.textLength,
        post.hasText ? 1 : 0,
        post.hasArabic ? 1 : 0,
        input.capturedAt,
      ),
  );

  for (let offset = 0; offset < statements.length; offset += 50) {
    await db.batch(statements.slice(offset, offset + 50));
  }

  return { channelId, snapshotId, postsCount: posts.length };
}

export async function getLatestChannelSnapshot(
  db: D1DatabaseLike,
  usernameInput: string,
): Promise<ChannelSnapshotData | null> {
  const username = usernameInput.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) return null;

  const row = await db
    .prepare(
      `SELECT
         c.id AS channel_id,
         c.username AS username,
         c.opted_out_at AS opted_out_at,
         s.id AS snapshot_id,
         s.captured_at AS captured_at,
         s.source AS source,
         s.title AS title,
         s.subscribers AS subscribers,
         s.subscribers_raw AS subscribers_raw,
         s.posts_count AS posts_count,
         s.views_covered AS views_covered,
         s.gate_verdict AS gate_verdict
       FROM channels c
       JOIN snapshots s ON s.channel_id = c.id
       WHERE c.username = ?
       ORDER BY s.captured_at DESC, s.id DESC
       LIMIT 1`,
    )
    .bind(username)
    .first<Record<string, unknown>>();

  if (!row) return null;

  const snapshotId = Number(row.snapshot_id);
  const statsRow = await db
    .prepare(
      `SELECT
         COUNT(views) AS views_count,
         AVG(views) AS avg_views,
         MAX(posted_at) AS latest_post_at,
         COALESCE(SUM(has_text), 0) AS text_posts,
         COALESCE(SUM(has_arabic), 0) AS arabic_posts
       FROM posts
       WHERE snapshot_id = ?`,
    )
    .bind(snapshotId)
    .first<Record<string, unknown>>();

  const postRows = await db
    .prepare(
      `SELECT post_id, posted_at, views, views_raw, text_length, has_text, has_arabic
       FROM posts
       WHERE snapshot_id = ?
       ORDER BY (posted_at IS NULL) ASC, posted_at DESC, id DESC
       LIMIT 20`,
    )
    .bind(snapshotId)
    .all<Record<string, unknown>>();

  const posts: StoredPost[] = postRows.results.map((postRow) => ({
    postId: String(postRow.post_id),
    postedAt: asStringOrNull(postRow.posted_at),
    views: asNumberOrNull(postRow.views),
    viewsRaw: asStringOrNull(postRow.views_raw),
    textLength: Number(postRow.text_length ?? 0),
    hasText: Number(postRow.has_text ?? 0) === 1,
    hasArabic: Number(postRow.has_arabic ?? 0) === 1,
  }));

  const postsCount = Number(row.posts_count ?? 0);
  const viewsCovered = Number(row.views_covered ?? 0);
  const avgViewsRaw = asNumberOrNull(statsRow?.avg_views);

  return {
    channel: {
      id: Number(row.channel_id),
      username: String(row.username),
      optedOutAt: asStringOrNull(row.opted_out_at),
    },
    snapshot: {
      id: snapshotId,
      capturedAt: String(row.captured_at),
      source: String(row.source),
      title: String(row.title),
      subscribers: asNumberOrNull(row.subscribers),
      subscribersRaw: asStringOrNull(row.subscribers_raw),
      postsCount,
      viewsCovered,
      gateVerdict: asStringOrNull(row.gate_verdict),
    },
    stats: {
      viewsCount: Number(statsRow?.views_count ?? 0),
      avgViews: avgViewsRaw === null ? null : Math.round(avgViewsRaw),
      latestPostAt: asStringOrNull(statsRow?.latest_post_at),
      textPosts: Number(statsRow?.text_posts ?? 0),
      arabicPosts: Number(statsRow?.arabic_posts ?? 0),
      viewsCoverageRate: postsCount > 0 ? viewsCovered / postsCount : 0,
    },
    posts,
  };
}

export async function setChannelOptOut(
  db: D1DatabaseLike,
  usernameInput: string,
  optedOutAt: string | null,
): Promise<boolean> {
  const username = usernameInput.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) return false;
  const result = await db
    .prepare("UPDATE channels SET opted_out_at = ?, updated_at = ? WHERE username = ?")
    .bind(optedOutAt, new Date().toISOString(), username)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export interface ChannelLinkResult {
  channelId: number;
  linkedNow: boolean;
}

/**
 * Links an existing analyzed channel to a user. The caller decides whether the user
 * must be an active Pro subscriber (bot /link flow); the public Media Kit checks the
 * subscription live on every request.
 */
export async function linkChannelToUser(
  db: D1DatabaseLike,
  usernameInput: string,
  userId: number,
  nowIso = new Date().toISOString(),
): Promise<ChannelLinkResult | null> {
  const username = usernameInput.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) return null;
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;

  const channel = await db
    .prepare("SELECT id FROM channels WHERE username = ?")
    .bind(username)
    .first<{ id: number }>();
  if (!channel) return null;
  const channelId = Number(channel.id);

  const inserted = await db
    .prepare(
      `INSERT INTO channel_links (channel_id, user_id, linked_at)
       VALUES (?, ?, ?)
       ON CONFLICT(channel_id, user_id) DO NOTHING`,
    )
    .bind(channelId, userId, nowIso)
    .run();
  return { channelId, linkedNow: (inserted.meta?.changes ?? 0) > 0 };
}

/** True while at least one linked user has an active, non-expired Pro subscription. */
export async function isChannelPro(
  db: D1DatabaseLike,
  channelId: number,
  nowIso: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
       FROM channel_links cl
       JOIN subscriptions s ON s.user_id = cl.user_id
       WHERE cl.channel_id = ?
         AND s.plan = 'pro'
         AND s.status = 'active'
         AND s.expires_at > ?
       LIMIT 1`,
    )
    .bind(channelId, nowIso)
    .first<{ ok: number }>();
  return row !== null;
}

export async function getUserIdByTelegramId(
  db: D1DatabaseLike,
  telegramUserId: number,
): Promise<number | null> {
  const row = await db
    .prepare("SELECT id FROM users WHERE telegram_user_id = ?")
    .bind(telegramUserId)
    .first<{ id: number }>();
  return row ? Number(row.id) : null;
}
