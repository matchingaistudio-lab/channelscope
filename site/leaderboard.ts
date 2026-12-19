import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import type { D1DatabaseLike } from "../shared/d1.ts";
import { escapeHtml, formatUtcTimestamp } from "../worker/src/html.ts";
import { loadSiteDataForCli } from "./loader.ts";
import {
  DEFAULT_LEADERBOARD_LIMIT,
  displayCount,
  formatRate,
  loadSiteData,
  resolveBaseUrl,
  resolveBotUrl,
  type RankedChannel,
  type SiteData,
} from "./model.ts";

/**
 * Leaderboard Publisher (Day 5): prepares a daily/weekly Telegram post with the
 * top 5 Arabic crypto channels by growth + engagement and sends it via Bot API.
 * `--dry-run` prints the post and never touches the network or Telegram secrets.
 */

export type LeaderboardPeriod = "daily" | "weekly";

export interface LeaderboardPostOptions {
  period?: LeaderboardPeriod;
  limit?: number;
  siteBaseUrl: string;
  botUrl: string;
  now?: Date;
}

export interface LeaderboardButton {
  text: string;
  url: string;
}

export interface LeaderboardReplyMarkup {
  inline_keyboard: LeaderboardButton[][];
}

export interface LeaderboardPost {
  text: string;
  channels: RankedChannel[];
  period: LeaderboardPeriod;
  replyMarkup: LeaderboardReplyMarkup;
}

const PERIOD_LABELS: Record<LeaderboardPeriod, string> = {
  daily: "التقرير اليومي",
  weekly: "التقرير الأسبوعي",
};

const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 10_000;
const MAX_LIMIT = 10;

function parsePeriod(raw: string | undefined): LeaderboardPeriod {
  const value = (raw ?? "daily").trim().toLowerCase();
  if (value === "daily" || value === "weekly") return value;
  throw new Error("period must be daily or weekly");
}

function parseLimit(raw: number | undefined): number {
  const value = raw ?? DEFAULT_LEADERBOARD_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

export function buildLeaderboardPost(data: SiteData, options: LeaderboardPostOptions): LeaderboardPost {
  const period = options.period ?? "daily";
  const limit = parseLimit(options.limit);
  const channels = data.ranked.slice(0, limit);
  if (channels.length === 0) {
    throw new Error("No eligible channels with growth/engagement data; refusing to publish an empty leaderboard.");
  }
  const dateLabel = formatUtcTimestamp((options.now ?? new Date()).toISOString()).slice(0, 10);
  const header = `🏆 <b>أفضل ${channels.length} قنوات كريبتو عربية نموًا وتفاعلًا</b>`;

  const botBase = options.botUrl.replace(/\/+$/, "");
  const botQuerySeparator = botBase.includes("?") ? "&" : "?";
  const siteBase = options.siteBaseUrl.replace(/\/+$/, "");
  const lines: string[] = [header, `🗓 <b>${PERIOD_LABELS[period]}</b> — ${escapeHtml(dateLabel)}`, ""];

  for (const channel of channels) {
    const claimUrl = `${botBase}${botQuerySeparator}start=ch_${encodeURIComponent(channel.username)}`;
    lines.push(
      `${channel.rank}. <b>${escapeHtml(channel.title)}</b>${channel.verified ? " ✅" : ""} — @${escapeHtml(channel.username)}`,
      `   👥 المشتركون: ${escapeHtml(displayCount(channel.subscribers))} · 👀 متوسط المشاهدات: ${escapeHtml(displayCount(channel.stats.avgViews))}`,
      `   📈 النمو: ${escapeHtml(formatRate(channel.growthRate, true))} · 💬 التفاعل: ${escapeHtml(formatRate(channel.engagementRate))}`,
      `   🔗 <a href="${escapeHtml(`${options.siteBaseUrl}/c/${channel.username}/`)}">صفحة القناة</a> · <a href="${escapeHtml(claimUrl)}">هل هي قناتك؟ أنشئ Media Kit</a>`,
    );
  }

  lines.push(
    "",
    `📊 الترتيب الكامل: <a href="${escapeHtml(`${siteBase}/`)}">ChannelScope</a>`,
    `🤖 هل تملك قناة كريبتو؟ أنشئ Media Kit لقناتك في 30 ثانية: <a href="${escapeHtml(botBase)}">افتح البوت</a>`,
    `🧪 تجربة 10 أيام: <a href="${escapeHtml(`${siteBase}/ads/`)}">احجز إعلانًا موثّقًا</a> · <a href="${escapeHtml(`${siteBase}/monetize/`)}">حوّل قناتك إلى اشتراك USDT</a>`,
  );

  return {
    text: lines.join("\n"),
    channels,
    period,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "🚀 أنشئ Media Kit لقناتك", url: botBase },
          { text: "📊 ترتيب القنوات", url: `${siteBase}/` },
        ],
      ],
    },
  };
}

export interface PublishLeaderboardOptions {
  data?: SiteData;
  db?: D1DatabaseLike;
  dryRun: boolean;
  period?: LeaderboardPeriod;
  limit?: number;
  now?: Date;
  siteBaseUrl: string;
  botUrl: string;
  telegramToken?: string;
  chatId?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

export interface LeaderboardPublishResult {
  dryRun: boolean;
  sent: boolean;
  period: LeaderboardPeriod;
  post: string;
  channels: RankedChannel[];
}

async function sendTelegramMessage(options: {
  token: string;
  chatId: string;
  apiBase: string;
  text: string;
  replyMarkup: LeaderboardReplyMarkup;
  fetchImpl: typeof fetch;
}): Promise<void> {
  const apiBase = options.apiBase.trim().replace(/\/+$/, "");
  let response: Response;
  try {
    response = await options.fetchImpl(`${apiBase}/bot${options.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: options.chatId,
        text: options.text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: options.replyMarkup,
      }),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Telegram sendMessage request failed: ${message}`);
  }

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const description =
      parsed && typeof parsed === "object" && typeof (parsed as { description?: unknown }).description === "string"
        ? (parsed as { description: string }).description
        : "request rejected";
    throw new Error(`Telegram sendMessage failed (HTTP ${response.status}): ${description}`);
  }
  if (parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === false) {
    const description =
      typeof (parsed as { description?: unknown }).description === "string"
        ? (parsed as { description: string }).description
        : "request rejected";
    throw new Error(`Telegram sendMessage failed: ${description}`);
  }
}

export async function publishLeaderboard(options: PublishLeaderboardOptions): Promise<LeaderboardPublishResult> {
  const now = options.now ?? new Date();
  const data = options.data ?? (options.db ? await loadSiteData(options.db, now) : null);
  if (!data) throw new Error("Either data or db must be provided to publishLeaderboard");

  const period = parsePeriod(options.period);
  const built = buildLeaderboardPost(data, {
    period,
    limit: options.limit,
    siteBaseUrl: options.siteBaseUrl,
    botUrl: options.botUrl,
    now,
  });

  if (options.dryRun) {
    return { dryRun: true, sent: false, period, post: built.text, channels: built.channels };
  }

  const token = (options.telegramToken ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const chatId = (options.chatId ?? process.env.TELEGRAM_LEADERBOARD_CHAT_ID ?? "").trim();
  if (!chatId) throw new Error("TELEGRAM_LEADERBOARD_CHAT_ID is not configured");
  const apiBase = (options.apiBase ?? process.env.TELEGRAM_API_BASE ?? DEFAULT_TELEGRAM_API_BASE).trim();

  await sendTelegramMessage({
    token,
    chatId,
    apiBase: apiBase || DEFAULT_TELEGRAM_API_BASE,
    text: built.text,
    replyMarkup: built.replyMarkup,
    fetchImpl: options.fetchImpl ?? fetch,
  });

  return { dryRun: false, sent: true, period, post: built.text, channels: built.channels };
}

const DEFAULT_DB_NAME = "channelscope-db";

export class LeaderboardArgumentError extends Error {}

export interface LeaderboardCliOptions {
  dryRun: boolean;
  period: LeaderboardPeriod;
  limit: number;
  dbName: string;
  remote: boolean;
  sqlitePath: string | null;
  siteBaseUrl: string;
  botUrl: string;
  chatId: string | null;
}

function printHelp(): void {
  console.log(`ChannelScope — leaderboard publisher (Day 5)

Usage:
  node site/leaderboard.ts [options]

Builds an Arabic HTML post for the top 5 crypto channels by growth + engagement
(with the bot link) and sends it to the public leaderboard channel via Telegram
Bot API. Reads the same D1 data as the static site generator.

Options:
  --dry-run               Print the post and exit without network/Telegram secrets
  --period <daily|weekly> Post period label (default: daily)
  --limit <n>             Number of channels (default: 5, max: 10)
  --site-base-url <url>   Public site base URL (default: SITE_BASE_URL)
  --bot-url <url>         Telegram bot URL (default: TELEGRAM_BOT_URL / TELEGRAM_BOT_USERNAME)
  --chat-id <id>          Leaderboard channel chat id (default: TELEGRAM_LEADERBOARD_CHAT_ID)
  --db <name>             D1 database name/binding (default: channelscope-db)
  --remote                Read from remote D1 (default: local D1 via Wrangler)
  --sqlite <path>         Read from a plain SQLite file instead of Wrangler (offline/tests)
  -h, --help              Show this help

Required environment for real publishing (not needed with --dry-run):
  TELEGRAM_BOT_TOKEN                Bot token with permission to post in the channel
  TELEGRAM_LEADERBOARD_CHAT_ID      e.g. @ChannelScopeRank or -1001234567890
  TELEGRAM_API_BASE                 Optional, defaults to https://api.telegram.org

Exit codes: 0 = published/dry-run OK, 1 = failure (nothing sent), 2 = invalid arguments.
`);
}

export function parseLeaderboardCliOptions(args: string[]): LeaderboardCliOptions | null {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        period: { type: "string" },
        limit: { type: "string" },
        "site-base-url": { type: "string" },
        "bot-url": { type: "string" },
        "chat-id": { type: "string" },
        db: { type: "string" },
        remote: { type: "boolean" },
        sqlite: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new LeaderboardArgumentError(error instanceof Error ? error.message : String(error));
  }
  if (parsedArgs.values.help) return null;

  let period: LeaderboardPeriod;
  let limit: number;
  let siteBaseUrl: string;
  let botUrl: string;
  try {
    const periodRaw = parsedArgs.values.period;
    if (periodRaw !== undefined && !/^(daily|weekly)$/i.test(periodRaw.trim())) {
      throw new Error("--period must be daily or weekly");
    }
    period = parsePeriod(periodRaw);
    if (parsedArgs.values.limit !== undefined && !/^\d+$/.test(parsedArgs.values.limit.trim())) {
      throw new Error("--limit must be an integer");
    }
    limit = parseLimit(parsedArgs.values.limit === undefined ? undefined : Number(parsedArgs.values.limit));
    siteBaseUrl = resolveBaseUrl(parsedArgs.values["site-base-url"]);
    botUrl = resolveBotUrl(parsedArgs.values["bot-url"]);
  } catch (error) {
    throw new LeaderboardArgumentError(error instanceof Error ? error.message : String(error));
  }

  const sqliteRaw = parsedArgs.values.sqlite?.trim();
  const chatIdRaw = parsedArgs.values["chat-id"]?.trim();
  return {
    dryRun: parsedArgs.values["dry-run"] === true,
    period,
    limit,
    dbName: parsedArgs.values.db?.trim() || DEFAULT_DB_NAME,
    remote: parsedArgs.values.remote === true,
    sqlitePath: sqliteRaw ? path.resolve(process.cwd(), sqliteRaw) : null,
    siteBaseUrl,
    botUrl,
    chatId: chatIdRaw ? chatIdRaw : null,
  };
}

async function main(): Promise<number> {
  let options: LeaderboardCliOptions | null;
  try {
    options = parseLeaderboardCliOptions(process.argv.slice(2));
  } catch (error) {
    if (error instanceof LeaderboardArgumentError) {
      console.error(`Argument error: ${error.message}`);
      console.error("Run with --help for usage.");
      return 2;
    }
    throw error;
  }
  if (options === null) {
    printHelp();
    return 0;
  }

  try {
    const now = new Date();
    const data = await loadSiteDataForCli({
      dbName: options.dbName,
      remote: options.remote,
      sqlitePath: options.sqlitePath,
      now,
    });
    const result = await publishLeaderboard({
      data,
      dryRun: options.dryRun,
      period: options.period,
      limit: options.limit,
      now,
      siteBaseUrl: options.siteBaseUrl,
      botUrl: options.botUrl,
      chatId: options.chatId ?? undefined,
    });

    if (result.dryRun) {
      console.log(result.post);
      console.log("\n---");
      console.log(`DRY RUN: لم يُرسل المنشور إلى تيليجرام (${result.channels.length} قناة).`);
    } else {
      console.log(`Leaderboard post sent to Telegram (${result.period}, ${result.channels.length} channel(s)).`);
    }
    return 0;
  } catch (error) {
    console.error(`Leaderboard publish FAILED (nothing sent): ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error("Leaderboard fatal error:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
