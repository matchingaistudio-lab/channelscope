import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { escapeHtml } from "../worker/src/html.ts";
import { resolveBaseUrl, resolveBotUrl } from "../site/model.ts";

/**
 * Ranking channel pinned intro post (Day 7 growth loop).
 *
 * Sends the Arabic intro/explainer post to the public ranking channel and pins
 * it so new visitors immediately understand ChannelScope and the Media Kit tool.
 * `--dry-run` prints the post and never touches the network or Telegram secrets.
 */

const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 10_000;

export interface RankingIntroPost {
  text: string;
  replyMarkup: {
    inline_keyboard: Array<Array<{ text: string; url: string }>>;
  };
}

export function buildRankingIntroPost(options: { siteBaseUrl: string; botUrl: string }): RankingIntroPost {
  const siteBase = options.siteBaseUrl.replace(/\/+$/, "");
  const botBase = options.botUrl.replace(/\/+$/, "");
  const botHandle = botBase.match(/^https?:\/\/t\.me\/([A-Za-z0-9_]{4,32})\/?$/i)?.[1] ?? null;

  const lines = [
    "📌 <b>مرحبًا بك في ChannelScope — ترتيب قنوات الكريبتو العربية</b>",
    "",
    "ننشر هنا أفضل القنوات الكريبتو العربية نموًا وتفاعلًا من بيانات عامة (<code>t.me/s</code>) نرصدها آليًا كل يوم.",
    "",
    "🧰 <b>ماذا يمكنك أن تفعل؟</b>",
    "• 📣 <b>معلن:</b> اطلب حجز إعلان موثّق في قنوات الكريبتو العربية.",
    "• 💰 <b>صاحب قناة:</b> أنشئ Media Kit لقناتك في 30 ثانية وسجّل اهتمامك بالاشتراكات المدفوعة بالـUSDT.",
    botHandle
      ? `• 🧩 <b>داخل المجموعات:</b> اكتب <code>@${escapeHtml(botHandle)}</code> ثم اسم القناة (وضع Inline) لعرض بطاقتها.`
      : "• 🧩 <b>داخل المجموعات:</b> استخدم وضع Inline في البوت لعرض بطاقة أي قناة.",
    "",
    "🧪 تجربة 10 أيام جارية: نجمع الطلبات والاهتمام فقط — لا يوجد دفع الآن.",
    "",
    `🔗 <a href="${escapeHtml(`${siteBase}/`)}">الموقع والترتيب الكامل</a> · <a href="${escapeHtml(botBase)}">افتح البوت</a>`,
  ];

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "🚀 أنشئ Media Kit لقناتك", url: botBase },
          { text: "📊 الترتيب الكامل", url: `${siteBase}/` },
        ],
        [
          { text: "📣 للمعلنين", url: `${siteBase}/ads/` },
          { text: "💰 لأصحاب القنوات", url: `${siteBase}/monetize/` },
        ],
      ],
    },
  };
}

function redact(value: string, token: string): string {
  return token ? value.split(token).join("***") : value;
}

async function callTelegramApi(
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`${apiBase}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error), token);
    throw new Error(`Telegram ${method} request failed: ${message}`);
  }

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }

  const okFlag = parsed && typeof parsed === "object" ? (parsed as { ok?: unknown }).ok : undefined;
  if (!response.ok || okFlag === false) {
    const rawDescription =
      parsed && typeof parsed === "object" && typeof (parsed as { description?: unknown }).description === "string"
        ? (parsed as { description: string }).description
        : "request rejected";
    const description = redact(rawDescription, token);
    throw new Error(
      response.ok
        ? `Telegram ${method} failed: ${description}`
        : `Telegram ${method} failed (HTTP ${response.status}): ${description}`,
    );
  }
  return parsed;
}

export interface PublishRankingIntroOptions {
  dryRun: boolean;
  siteBaseUrl: string;
  botUrl: string;
  telegramToken?: string;
  chatId?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

export interface RankingIntroPublishResult {
  dryRun: boolean;
  sent: boolean;
  pinned: boolean;
  messageId: number | null;
  text: string;
}

export async function publishRankingIntro(
  options: PublishRankingIntroOptions,
): Promise<RankingIntroPublishResult> {
  const post = buildRankingIntroPost({ siteBaseUrl: options.siteBaseUrl, botUrl: options.botUrl });
  if (options.dryRun) {
    return { dryRun: true, sent: false, pinned: false, messageId: null, text: post.text };
  }

  const token = (options.telegramToken ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const chatId = (options.chatId ?? process.env.TELEGRAM_LEADERBOARD_CHAT_ID ?? "").trim();
  if (!chatId) throw new Error("TELEGRAM_LEADERBOARD_CHAT_ID is not configured");
  const apiBase = (options.apiBase ?? process.env.TELEGRAM_API_BASE ?? DEFAULT_TELEGRAM_API_BASE)
    .trim()
    .replace(/\/+$/, "") || DEFAULT_TELEGRAM_API_BASE;
  const fetchImpl = options.fetchImpl ?? fetch;

  const sent = await callTelegramApi(fetchImpl, apiBase, token, "sendMessage", {
    chat_id: chatId,
    text: post.text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: post.replyMarkup,
  });
  const rawMessageId =
    sent && typeof sent === "object"
      ? (sent as { result?: { message_id?: unknown } }).result?.message_id
      : undefined;
  const messageId = typeof rawMessageId === "number" && Number.isSafeInteger(rawMessageId) ? rawMessageId : null;
  if (messageId === null) {
    throw new Error("Telegram sendMessage returned no message_id; intro sent but not pinned");
  }

  await callTelegramApi(fetchImpl, apiBase, token, "pinChatMessage", {
    chat_id: chatId,
    message_id: messageId,
    disable_notification: true,
  });

  return { dryRun: false, sent: true, pinned: true, messageId, text: post.text };
}

export class RankingIntroArgumentError extends Error {}

export interface RankingIntroCliOptions {
  dryRun: boolean;
  siteBaseUrl: string;
  botUrl: string;
  chatId: string | null;
  apiBase: string | null;
}

function printHelp(): void {
  console.log(`ChannelScope — ranking channel pinned intro post (Day 7)

Usage:
  node scripts/ranking-intro.ts [options]

Sends the Arabic ChannelScope intro post to the public ranking channel and pins it.
Required environment for real publishing (not needed with --dry-run):
  TELEGRAM_BOT_TOKEN              Bot token that is admin in the ranking channel
  TELEGRAM_LEADERBOARD_CHAT_ID    Ranking channel chat id (or pass --chat-id)
  TELEGRAM_API_BASE               Optional, defaults to https://api.telegram.org

Options:
  --dry-run               Print the post and exit without network or secrets
  --site-base-url <url>   Public site base URL (default: SITE_BASE_URL)
  --bot-url <url>         Bot URL (default: TELEGRAM_BOT_URL / TELEGRAM_BOT_USERNAME)
  --chat-id <id>          Ranking channel chat id (default: TELEGRAM_LEADERBOARD_CHAT_ID)
  -h, --help              Show this help

Exit codes: 0 = sent/pinned or dry-run OK, 1 = failure, 2 = invalid arguments.
`);
}

export function parseRankingIntroCliOptions(args: string[]): RankingIntroCliOptions | null {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        "site-base-url": { type: "string" },
        "bot-url": { type: "string" },
        "chat-id": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new RankingIntroArgumentError(error instanceof Error ? error.message : String(error));
  }
  if (parsedArgs.values.help) return null;

  let siteBaseUrl: string;
  let botUrl: string;
  try {
    siteBaseUrl = resolveBaseUrl(parsedArgs.values["site-base-url"]);
    botUrl = resolveBotUrl(parsedArgs.values["bot-url"]);
  } catch (error) {
    throw new RankingIntroArgumentError(error instanceof Error ? error.message : String(error));
  }

  return {
    dryRun: parsedArgs.values["dry-run"] === true,
    siteBaseUrl,
    botUrl,
    chatId: parsedArgs.values["chat-id"]?.trim() || null,
    apiBase: null,
  };
}

async function main(): Promise<number> {
  let options: RankingIntroCliOptions | null;
  try {
    options = parseRankingIntroCliOptions(process.argv.slice(2));
  } catch (error) {
    if (error instanceof RankingIntroArgumentError) {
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
    const result = await publishRankingIntro({
      dryRun: options.dryRun,
      siteBaseUrl: options.siteBaseUrl,
      botUrl: options.botUrl,
      chatId: options.chatId ?? undefined,
    });
    if (result.dryRun) {
      console.log(result.text);
      console.log("\n---");
      console.log("DRY RUN: لم يُرسل منشور التعريف إلى تيليجرام ولم يُثبّت (no network).");
    } else {
      console.log(`Ranking intro post sent and pinned (message_id=${result.messageId}).`);
    }
    return 0;
  } catch (error) {
    console.error(`Ranking intro publish FAILED: ${error instanceof Error ? error.message : String(error)}`);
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
      console.error("Ranking intro fatal error:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
