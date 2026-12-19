import type { BotDeps } from "./bot.ts";
import { escapeHtml, formatCount, formatUtcTimestamp } from "./html.ts";
import type {
  InlineKeyboardButton,
  InlineQueryResultArticle,
  TelegramInlineQuery,
} from "./telegram.ts";

/**
 * Telegram Inline Mode handler for ChannelScope.
 *
 * Lets users type `@<bot> <query>` in any chat/group to get a tracked public
 * channel card with its latest PASS analytics and deep links into the bot.
 * Only public PASS snapshots of non-opted-out channels are returned; opted-out
 * channels never appear. Empty/no-match queries return a promo card instead.
 */

const INLINE_RESULT_LIMIT = 10;
const DEFAULT_BOT_URL = "https://t.me/ChannelScopeeBot";

interface InlineChannelRow {
  username: string;
  title: string;
  subscribers: number | null;
  subscribersRaw: string | null;
  capturedAt: string;
  avgViews: number | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function normalizeInlineQuery(raw: string | undefined): string {
  return (raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .replace(/^@+/, "")
    .replace(/\s+/g, " ")
    .slice(0, 64);
}

function asNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function botStartUrl(botBase: string, payload: string): string {
  const separator = botBase.includes("?") ? "&" : "?";
  return `${botBase}${separator}start=${encodeURIComponent(payload)}`;
}

function percentText(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

const INLINE_CHANNELS_CTE = `WITH latest AS (
  SELECT s.id AS snapshot_id,
         s.channel_id,
         s.title,
         s.subscribers,
         s.subscribers_raw,
         s.captured_at,
         ROW_NUMBER() OVER (
           PARTITION BY s.channel_id
           ORDER BY s.captured_at DESC, s.id DESC
         ) AS rn
  FROM snapshots s
  WHERE s.gate_verdict = 'PASS'
)`;

async function searchInlineChannels(deps: BotDeps, query: string): Promise<InlineChannelRow[]> {
  const orderAndLimit = `ORDER BY (l.subscribers IS NULL) ASC, l.subscribers DESC, c.username ASC LIMIT ?`;
  const statement = query
    ? deps.db
        .prepare(
          `${INLINE_CHANNELS_CTE}
           SELECT c.username,
                  l.title,
                  l.subscribers,
                  l.subscribers_raw,
                  l.captured_at,
                  (SELECT AVG(p.views) FROM posts p
                    WHERE p.snapshot_id = l.snapshot_id AND p.views IS NOT NULL) AS avg_views
           FROM channels c
           JOIN latest l ON l.channel_id = c.id AND l.rn = 1
           WHERE c.opted_out_at IS NULL
             AND (lower(c.username) LIKE ? ESCAPE '\\' OR lower(l.title) LIKE ? ESCAPE '\\')
           ${orderAndLimit}`,
        )
        .bind(
          `%${escapeLike(query.toLowerCase())}%`,
          `%${escapeLike(query.toLowerCase())}%`,
          INLINE_RESULT_LIMIT,
        )
    : deps.db
        .prepare(
          `${INLINE_CHANNELS_CTE}
           SELECT c.username,
                  l.title,
                  l.subscribers,
                  l.subscribers_raw,
                  l.captured_at,
                  (SELECT AVG(p.views) FROM posts p
                    WHERE p.snapshot_id = l.snapshot_id AND p.views IS NOT NULL) AS avg_views
           FROM channels c
           JOIN latest l ON l.channel_id = c.id AND l.rn = 1
           WHERE c.opted_out_at IS NULL
           ${orderAndLimit}`,
        )
        .bind(INLINE_RESULT_LIMIT);

  const result = await statement.all<Record<string, unknown>>();
  const rows: InlineChannelRow[] = [];
  for (const row of result.results) {
    const username = asStringOrNull(row.username)?.trim().toLowerCase() ?? "";
    if (!username) continue;
    const title = asStringOrNull(row.title)?.trim() || username;
    rows.push({
      username,
      title,
      subscribers: asNumberOrNull(row.subscribers),
      subscribersRaw: asStringOrNull(row.subscribers_raw),
      capturedAt: asStringOrNull(row.captured_at) ?? "",
      avgViews: asNumberOrNull(row.avg_views),
    });
  }
  return rows;
}

function formatSubscribers(row: InlineChannelRow): string {
  if (row.subscribers !== null) {
    return row.subscribersRaw
      ? `${row.subscribersRaw} (${formatCount(row.subscribers)})`
      : formatCount(row.subscribers);
  }
  return row.subscribersRaw ?? "—";
}

function buildChannelInlineArticle(
  row: InlineChannelRow,
  siteBase: string,
  botBase: string,
): InlineQueryResultArticle {
  const subscribers = formatSubscribers(row);
  const avgViews = row.avgViews !== null ? formatCount(Math.round(row.avgViews)) : "—";
  const engagement =
    row.subscribers !== null && row.subscribers > 0 && row.avgViews !== null
      ? percentText(row.avgViews / row.subscribers)
      : "—";
  const pageUrl = `${siteBase}/c/${row.username}/`;

  const messageText = [
    `📊 <b>${escapeHtml(row.title)}</b> — @${escapeHtml(row.username)}`,
    "",
    `👥 المشتركون: ${escapeHtml(subscribers)}`,
    `👀 متوسط المشاهدات: ${escapeHtml(avgViews)}`,
    `💬 التفاعل: ${escapeHtml(engagement)}`,
    `🕒 آخر تحديث: ${escapeHtml(formatUtcTimestamp(row.capturedAt))}`,
    "",
    `🔗 <a href="${escapeHtml(pageUrl)}">صفحة Media Kit على ChannelScope</a>`,
  ].join("\n");

  const keyboard: InlineKeyboardButton[][] = [
    [
      { text: "📣 أعلن في هذه القناة", url: botStartUrl(botBase, `ads_${row.username}`) },
      { text: "💰 سجّل قناتك", url: botStartUrl(botBase, `monetize_${row.username}`) },
    ],
    [
      { text: "🌐 صفحة Media Kit", url: pageUrl },
      { text: "🔐 وثّق الملكية", url: botStartUrl(botBase, `claim_${row.username}`) },
    ],
  ];

  return {
    type: "article",
    id: `ch_${row.username}`,
    title: `📊 ${row.title} (@${row.username})`,
    description: `👥 ${subscribers} مشترك · 👀 ${avgViews} متوسط مشاهدة · 💬 ${engagement}`,
    input_message_content: {
      message_text: messageText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    reply_markup: { inline_keyboard: keyboard },
  };
}

export function buildInlinePromoArticle(siteBase: string, botBase: string): InlineQueryResultArticle {
  const messageText = [
    "🚀 <b>أنشئ Media Kit لقناتك في 30 ثانية</b>",
    "",
    "أرسل معرف قناتك العامة إلى بوت ChannelScope واحصل على بطاقة أداء جاهزة للمعلنين.",
    `🤖 <a href="${escapeHtml(botBase)}">افتح البوت</a> · 📊 <a href="${escapeHtml(`${siteBase}/`)}">ترتيب قنوات الكريبتو العربية</a>`,
    "🧪 تجربة 10 أيام: نسجّل الطلبات والاهتمام فقط — لا يوجد دفع الآن.",
  ].join("\n");

  return {
    type: "article",
    id: "channelscope_promo",
    title: "🚀 أنشئ Media Kit لقناتك في 30 ثانية",
    description: "أرسل @channel إلى البوت واحصل على بطاقة أداء ورابط Media Kit جاهز للمعلنين.",
    input_message_content: {
      message_text: messageText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    reply_markup: {
      inline_keyboard: [[{ text: "🤖 افتح البوت وابدأ", url: botBase }]],
    },
  };
}

export async function handleInlineQuery(inlineQuery: TelegramInlineQuery, deps: BotDeps): Promise<void> {
  const siteBase = deps.baseUrl.replace(/\/+$/, "");
  const botBase = (deps.env.TELEGRAM_BOT_URL?.trim() || DEFAULT_BOT_URL).replace(/\/+$/, "");
  const query = normalizeInlineQuery(inlineQuery.query);
  const promo = buildInlinePromoArticle(siteBase, botBase);

  let results: InlineQueryResultArticle[] = [];
  try {
    const rows = await searchInlineChannels(deps, query);
    results = rows.map((row) => buildChannelInlineArticle(row, siteBase, botBase));
  } catch (error) {
    // Never fabricate channel data; fall back to the promo card and answer Telegram.
    console.error("Inline channel search failed:", errorMessage(error));
    results = [];
  }
  if (results.length === 0) results = [promo];

  try {
    await deps.telegram.answerInlineQuery({
      inline_query_id: inlineQuery.id,
      results,
      cache_time: 60,
      is_personal: false,
      switch_pm_text: "🚀 أنشئ Media Kit لقناتك",
      switch_pm_parameter: "inline",
    });
  } catch (error) {
    console.error("answerInlineQuery failed:", errorMessage(error));
  }
}
