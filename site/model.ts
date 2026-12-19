import type { D1DatabaseLike } from "../shared/d1.ts";
import { formatCount } from "../worker/src/html.ts";

/**
 * ChannelScope static-site + leaderboard data model (Day 5).
 *
 * - Reads channels, snapshots and post metrics only (never message content).
 * - Opted-out channels are excluded from every public artifact.
 * - A channel page becomes indexable only after at least 7 stored PASS snapshots
 *   (INDEXABLE_MIN_SNAPSHOTS), preventing thin-content indexing penalties.
 * - All displayed analytics are derived from stored data; missing values stay "—".
 */

export const INDEXABLE_MIN_SNAPSHOTS = 7;
export const DEFAULT_SITE_BASE_URL = "https://channelscope.pages.dev";
export const DEFAULT_BOT_URL = "https://t.me/ChannelScopeBot";
export const DEFAULT_LEADERBOARD_LIMIT = 5;
export const HOME_LEADERBOARD_LIMIT = 10;
/** Tiny channels are excluded from the public ranking to keep it meaningful for advertisers. */
export const MIN_RANKED_SUBSCRIBERS = 1000;

export type SqlExecutor = (sql: string) => Promise<Record<string, unknown>[]>;

/**
 * Shared read-only SQL. Only gate-verified PASS snapshots enter the public site;
 * bot live previews (gate_verdict IS NULL) stay private to the bot and never
 * create public pages or ranking entries. The posts query expands only the
 * latest PASS snapshot per channel so the site build never loads unbounded history.
 */
export const SITE_SQL = {
  channels: `SELECT id, username, title, opted_out_at
     FROM channels
     ORDER BY username ASC`,
  snapshots: `SELECT id, channel_id, captured_at, source, title, subscribers, subscribers_raw,
            posts_count, views_covered, gate_verdict
     FROM snapshots
     WHERE gate_verdict = 'PASS'
     ORDER BY channel_id ASC, captured_at ASC, id ASC`,
  posts: `WITH latest_snapshots AS (
       SELECT s.id,
              ROW_NUMBER() OVER (
                PARTITION BY s.channel_id
                ORDER BY s.captured_at DESC, s.id DESC
              ) AS rn
       FROM snapshots s
       WHERE s.gate_verdict = 'PASS'
     )
     SELECT p.snapshot_id, p.post_id, p.posted_at, p.views, p.views_raw,
            p.text_length, p.has_text, p.has_arabic
     FROM posts p
     JOIN latest_snapshots ls ON ls.id = p.snapshot_id AND ls.rn = 1
     ORDER BY p.snapshot_id ASC, (p.posted_at IS NULL) ASC, p.posted_at DESC, p.id DESC`,
  verifiedChannels: `SELECT DISTINCT lower(channel_username) AS username
     FROM validation_leads
     WHERE lead_type = 'claim'
       AND status = 'verified'
       AND channel_username IS NOT NULL`,
} as const;

export interface SitePost {
  postId: string;
  postedAt: string | null;
  views: number | null;
  viewsRaw: string | null;
  textLength: number;
  hasText: boolean;
  hasArabic: boolean;
}

export interface SiteSnapshot {
  id: number;
  capturedAt: string;
  source: string;
  title: string;
  subscribers: number | null;
  subscribersRaw: string | null;
  postsCount: number;
  viewsCovered: number;
  gateVerdict: string | null;
}

export interface SiteStats {
  viewsCount: number;
  avgViews: number | null;
  latestPostAt: string | null;
  textPosts: number;
  arabicPosts: number;
  viewsCoverageRate: number;
}

export interface SiteChannel {
  id: number;
  username: string;
  title: string;
  snapshotCount: number;
  indexable: boolean;
  /** True when an automated ownership claim has been verified for this channel. */
  verified: boolean;
  latestSnapshot: SiteSnapshot;
  stats: SiteStats;
  posts: SitePost[];
  subscribers: number | null;
  subscribersRaw: string | null;
  growthRate: number | null;
  engagementRate: number | null;
  score: number;
}

export interface RankedChannel extends SiteChannel {
  rank: number;
}

export interface SiteData {
  generatedAt: string;
  channels: SiteChannel[];
  ranked: RankedChannel[];
}

const USERNAME_RE = /^[a-z0-9_]{5,32}$/;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRequiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label}: expected a non-empty string`);
  }
  return value;
}

function asRequiredInt(value: unknown, label: string): number {
  const numeric = typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : NaN;
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error(`${label}: expected a non-negative safe integer`);
  }
  return numeric;
}

function timestampValue(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function displayCount(value: number | null): string {
  return value === null ? "—" : formatCount(value);
}

/** Percent formatting for analytics/rates only (never used for monetary amounts). */
export function formatRate(rate: number | null, signed = false): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  const pct = rate * 100;
  const fixed = Math.abs(pct).toFixed(1);
  if (!signed) return `${fixed}%`;
  if (pct > 0) return `+${fixed}%`;
  if (pct < 0) return `-${fixed}%`;
  return "0.0%";
}

export function normalizeHttpUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} is empty`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use https:// or http://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${label} must not contain a query string or hash`);
  }
  return trimmed.replace(/\/+$/, "");
}

export function resolveBaseUrl(raw?: string | null): string {
  const value = raw?.trim() || process.env.SITE_BASE_URL?.trim() || DEFAULT_SITE_BASE_URL;
  return normalizeHttpUrl(value, "site base URL");
}

export function resolveBotUrl(raw?: string | null): string {
  const explicit = raw?.trim();
  if (explicit) return normalizeHttpUrl(explicit, "bot URL");
  const fromEnv = process.env.TELEGRAM_BOT_URL?.trim();
  if (fromEnv) return normalizeHttpUrl(fromEnv, "TELEGRAM_BOT_URL");
  const username = process.env.TELEGRAM_BOT_USERNAME?.trim();
  if (username) {
    if (!/^[A-Za-z0-9_]{4,32}$/.test(username)) {
      throw new Error("TELEGRAM_BOT_USERNAME is invalid");
    }
    return `https://t.me/${username}`;
  }
  return DEFAULT_BOT_URL;
}

interface MutableStats {
  viewsCount: number;
  viewsSum: number;
  latestPostAt: string | null;
  latestPostMs: number;
  textPosts: number;
  arabicPosts: number;
}

function emptyMutableStats(): MutableStats {
  return { viewsCount: 0, viewsSum: 0, latestPostAt: null, latestPostMs: -Infinity, textPosts: 0, arabicPosts: 0 };
}

/**
 * Loads all public site data through a SQL executor.
 * The CLI wires the executor to Wrangler / a SQLite file; tests wire it directly.
 */
export async function loadSiteDataFromExecutor(executor: SqlExecutor, now: Date = new Date()): Promise<SiteData> {
  const generatedAt = now.toISOString();
  const channelRows = await executor(SITE_SQL.channels);
  const snapshotRows = await executor(SITE_SQL.snapshots);
  const postRows = await executor(SITE_SQL.posts);
  const verifiedRows = await executor(SITE_SQL.verifiedChannels);

  const verifiedUsernames = new Set<string>();
  for (const row of verifiedRows) {
    const verifiedUsername = asStringOrNull(row.username)?.trim().toLowerCase();
    if (verifiedUsername) verifiedUsernames.add(verifiedUsername);
  }

  const snapshotsByChannel = new Map<number, SiteSnapshot[]>();
  for (const row of snapshotRows) {
    const channelId = asRequiredInt(row.channel_id, "snapshots.channel_id");
    const snapshot: SiteSnapshot = {
      id: asRequiredInt(row.id, "snapshots.id"),
      capturedAt: asRequiredString(row.captured_at, "snapshots.captured_at"),
      source: asRequiredString(row.source, "snapshots.source"),
      title: asRequiredString(row.title, "snapshots.title"),
      subscribers: asNumberOrNull(row.subscribers),
      subscribersRaw: asStringOrNull(row.subscribers_raw),
      postsCount: asRequiredInt(row.posts_count, "snapshots.posts_count"),
      viewsCovered: asRequiredInt(row.views_covered, "snapshots.views_covered"),
      gateVerdict: asStringOrNull(row.gate_verdict),
    };
    const list = snapshotsByChannel.get(channelId);
    if (list) list.push(snapshot);
    else snapshotsByChannel.set(channelId, [snapshot]);
  }

  const statsBySnapshot = new Map<number, MutableStats>();
  const postsBySnapshot = new Map<number, SitePost[]>();
  for (const row of postRows) {
    const snapshotId = asRequiredInt(row.snapshot_id, "posts.snapshot_id");
    const post: SitePost = {
      postId: asRequiredString(row.post_id, "posts.post_id"),
      postedAt: asStringOrNull(row.posted_at),
      views: asNumberOrNull(row.views),
      viewsRaw: asStringOrNull(row.views_raw),
      textLength: asRequiredInt(row.text_length, "posts.text_length"),
      hasText: asRequiredInt(row.has_text, "posts.has_text") === 1,
      hasArabic: asRequiredInt(row.has_arabic, "posts.has_arabic") === 1,
    };
    const postList = postsBySnapshot.get(snapshotId);
    if (postList) postList.push(post);
    else postsBySnapshot.set(snapshotId, [post]);

    let stats = statsBySnapshot.get(snapshotId);
    if (!stats) {
      stats = emptyMutableStats();
      statsBySnapshot.set(snapshotId, stats);
    }
    if (post.views !== null) {
      stats.viewsCount += 1;
      stats.viewsSum += post.views;
    }
    if (post.hasText) stats.textPosts += 1;
    if (post.hasArabic) stats.arabicPosts += 1;
    if (post.postedAt) {
      const postedMs = Date.parse(post.postedAt);
      if (Number.isFinite(postedMs) && postedMs > stats.latestPostMs) {
        stats.latestPostMs = postedMs;
        stats.latestPostAt = post.postedAt;
      }
    }
  }

  const channels: SiteChannel[] = [];

  for (const row of channelRows) {
    const id = asRequiredInt(row.id, "channels.id");
    const username = asRequiredString(row.username, "channels.username");
    if (!USERNAME_RE.test(username)) {
      throw new Error(`Invalid channel username in database: ${username}`);
    }
    if (row.opted_out_at !== null && row.opted_out_at !== undefined) {
      continue; // Automated/public opt-out: never generate a page or list this channel.
    }

    const snapshots = snapshotsByChannel.get(id);
    if (!snapshots || snapshots.length === 0) continue;

    snapshots.sort((left, right) => {
      const delta = timestampValue(left.capturedAt) - timestampValue(right.capturedAt);
      return delta !== 0 ? delta : left.id - right.id;
    });
    const latest = snapshots[snapshots.length - 1];
    const mutable = statsBySnapshot.get(latest.id) ?? emptyMutableStats();
    const stats: SiteStats = {
      viewsCount: mutable.viewsCount,
      avgViews: mutable.viewsCount > 0 ? Math.round(mutable.viewsSum / mutable.viewsCount) : null,
      latestPostAt: mutable.latestPostAt,
      textPosts: mutable.textPosts,
      arabicPosts: mutable.arabicPosts,
      viewsCoverageRate: latest.postsCount > 0 ? latest.viewsCovered / latest.postsCount : 0,
    };

    const title = latest.title.trim() || asStringOrNull(row.title)?.trim() || username;
    const subscribers = latest.subscribers;
    const engagementRate =
      subscribers !== null && subscribers > 0 && stats.avgViews !== null ? stats.avgViews / subscribers : null;

    let growthRate: number | null = null;
    if (subscribers !== null) {
      const baseline = snapshots.find(
        (snapshot) => snapshot.id !== latest.id && snapshot.subscribers !== null && snapshot.subscribers > 0,
      );
      if (baseline && baseline.subscribers !== null && baseline.subscribers > 0) {
        growthRate = (subscribers - baseline.subscribers) / baseline.subscribers;
      }
    }

    const score = (engagementRate ?? 0) * 0.5 + (growthRate ?? 0) * 0.5;

    channels.push({
      id,
      username,
      title,
      snapshotCount: snapshots.length,
      indexable: snapshots.length >= INDEXABLE_MIN_SNAPSHOTS,
      verified: verifiedUsernames.has(username.toLowerCase()),
      latestSnapshot: latest,
      stats,
      posts: (postsBySnapshot.get(latest.id) ?? []).slice(0, 10),
      subscribers,
      subscribersRaw: latest.subscribersRaw,
      growthRate,
      engagementRate,
      score,
    });
  }

  channels.sort((left, right) => left.username.localeCompare(right.username));

  const ranked: RankedChannel[] = channels
    .filter(
      (channel) =>
        channel.subscribers !== null &&
        channel.subscribers >= MIN_RANKED_SUBSCRIBERS &&
        (channel.growthRate !== null || channel.engagementRate !== null),
    )
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const growthDelta = (right.growthRate ?? 0) - (left.growthRate ?? 0);
      if (growthDelta !== 0) return growthDelta;
      const engagementDelta = (right.engagementRate ?? 0) - (left.engagementRate ?? 0);
      if (engagementDelta !== 0) return engagementDelta;
      const subsDelta = (right.subscribers ?? -1) - (left.subscribers ?? -1);
      if (subsDelta !== 0) return subsDelta;
      return left.username.localeCompare(right.username);
    })
    .map((channel, index) => ({ ...channel, rank: index + 1 }));

  return { generatedAt, channels, ranked };
}

export async function loadSiteData(db: D1DatabaseLike, now: Date = new Date()): Promise<SiteData> {
  return loadSiteDataFromExecutor(async (sql) => {
    const result = await db.prepare(sql).all<Record<string, unknown>>();
    return result.results;
  }, now);
}

export function describeSiteDataError(error: unknown): string {
  return errorMessage(error);
}
