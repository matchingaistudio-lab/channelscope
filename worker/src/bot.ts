import type { D1DatabaseLike } from "../../shared/d1.ts";
import { normalizeChannelUsername, parseChannelPage, type ParsedChannel } from "../../scraper/parse.ts";
import type { Env } from "./env.ts";
import { escapeHtml, formatCount, formatUtcTimestamp } from "./html.ts";
import { handleInlineQuery } from "./inline.ts";
import { isUserPro } from "./ledger.ts";
import {
  getLatestChannelSnapshot,
  getOrCreateDepositAddress,
  getUserIdByTelegramId,
  isChannelPro,
  linkChannelToUser,
  saveChannelSnapshot,
  upsertUser,
  type ChannelSnapshotData,
  type TelegramUserProfile,
} from "./repository.ts";
import {
  handleValidationCallback,
  continueValidationText,
  startAdvertiserFlow,
  startClaimFlow,
  startMonetizeFlow,
} from "./validation-bot.ts";
import { clearValidationSession, isChannelVerified, recordValidationEvent } from "./validation.ts";
import type {
  SendMessagePayload,
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramSender,
  TelegramUpdate,
  TelegramUser,
} from "./telegram.ts";

export const UPGRADE_CALLBACK_DATA = "pro:upgrade";
export const UPGRADE_BUTTON_TEXT = "ترقية إلى Pro (10 USDT)";
export const BEP20_WARNING_TEXT = "BEP20 فقط — أرسل 11 USDT لتغطية رسوم السحب";
export const RANKING_CHANNEL_URL = "https://t.me/ChannelScopeRanking";

const LIVE_FETCH_TIMEOUT_MS = 15_000;
const LIVE_FETCH_ATTEMPTS = 2;
const DEFAULT_SNAPSHOT_MAX_AGE_HOURS = 24;

export interface BotDeps {
  db: D1DatabaseLike;
  env: Env;
  telegram: TelegramSender;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  baseUrl: string;
}

export const START_MESSAGE =
  "👋 <b>مرحبًا بك في ChannelScope!</b>\n\n" +
  "أنا بوت تحليلات قنوات الكريبتو العربية على تيليجرام.\n\n" +
  "اختر ما يناسبك:\n" +
  "• 📣 <b>معلن؟</b> اطلب حجز إعلان في أفضل قنوات الكريبتو العربية.\n" +
  "• 💰 <b>صاحب قناة؟</b> سجّل قناتك لتحويلها إلى دخل شهري بالـUSDT.\n" +
  "• 🔎 أو أرسل لي معرف قناة عامة (مثل <code>@channel</code>) لأعرض بطاقة أدائها ورابط Media Kit.\n" +
  "• 🧩 <b>داخل المجموعات:</b> اكتب <code>@ChannelScopeeBot اسم القناة</code> (وضع Inline) لعرض بطاقتها ومشاركتها.\n\n" +
  "💎 بعد الاشتراك في Pro استخدم <code>/link @channel</code> لعرض Media Kit بدون علامة مائية.\n\n" +
  `📊 تابع ترتيب أفضل قنوات الكريبتو العربية: <a href="${RANKING_CHANNEL_URL}">قناة ChannelScope Ranking</a>\n\n` +
  "🔒 أقرأ الصفحات العامة فقط (<code>t.me/s</code>) ولا أحتفظ بمحتوى الرسائل.";

const INVALID_CHANNEL_MESSAGE =
  "لم أتعرف على معرف قناة صالح.\nأرسل معرف قناة عامة مثل <code>@channel</code> أو رابط <code>t.me/channel</code>.";

const UNKNOWN_COMMAND_MESSAGE = "استخدم /start للبدء، ثم أرسل معرف قناة عامة مثل <code>@channel</code>.";

const NOT_PUBLIC_MESSAGE =
  "لم أجد قناة عامة بهذا المعرف.\nتأكد أن القناة عامة وأن المعرف صحيح (مثل <code>@channel</code>).";

const SOURCE_UNAVAILABLE_MESSAGE =
  "⚠️ تعذّر الوصول إلى بيانات القناة من تيليجرام الآن. حاول بعد قليل.";

const SHAPE_CHANGED_MESSAGE =
  "⚠️ تعذّر قراءة بيانات القناة بأمان لأن بنية المصدر تغيّرت (Fail-Closed).\nلن أعرض أرقامًا غير موثوقة؛ حاول لاحقًا.";

const INTERNAL_ERROR_MESSAGE = "⚠️ حدث خطأ مؤقت أثناء تجهيز بطاقة القناة. حاول بعد قليل أو أرسل /start.";

type LiveFetchResult =
  | { kind: "parsed"; parsed: ParsedChannel }
  | { kind: "http_error"; message: string }
  | { kind: "fetch_error"; message: string };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function profileOf(user: TelegramUser): TelegramUserProfile {
  return {
    id: user.id,
    username: user.username ?? null,
    first_name: user.first_name ?? null,
    language_code: user.language_code ?? null,
  };
}

function snapshotMaxAgeHours(env: Env): number {
  const raw = env.SNAPSHOT_MAX_AGE_HOURS;
  if (!raw) return DEFAULT_SNAPSHOT_MAX_AGE_HOURS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_SNAPSHOT_MAX_AGE_HOURS;
}

function isSnapshotFresh(capturedAt: string, now: Date, maxAgeHours: number): boolean {
  const capturedMs = Date.parse(capturedAt);
  if (!Number.isFinite(capturedMs)) return false;
  const ageMs = now.getTime() - capturedMs;
  return ageMs >= -5 * 60_000 && ageMs <= maxAgeHours * 3_600_000;
}

async function fetchPublicChannel(username: string, fetchImpl: typeof fetch): Promise<LiveFetchResult> {
  const url = `https://t.me/s/${username}`;
  let lastError = "unknown error";

  for (let attempt = 1; attempt <= LIVE_FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(LIVE_FETCH_TIMEOUT_MS),
        headers: {
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
          "user-agent": "ChannelScopeBot/0.2 (public preview card)",
        },
      });

      if (response.ok) {
        const html = await response.text();
        return { kind: "parsed", parsed: parseChannelPage(html) };
      }

      lastError = `HTTP ${response.status}`;
      const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= LIVE_FETCH_ATTEMPTS) return { kind: "http_error", message: lastError };
      await sleep(600);
    } catch (error) {
      lastError = errorMessage(error);
      if (attempt >= LIVE_FETCH_ATTEMPTS) return { kind: "fetch_error", message: lastError };
      await sleep(600);
    }
  }

  return { kind: "fetch_error", message: lastError };
}

export interface ChannelCardOptions {
  verified?: boolean;
  /** Bot base URL (https://t.me/<bot>) used for growth deep links inside the card. */
  botBase?: string;
}

function botBaseUrl(env: Env): string {
  return (env.TELEGRAM_BOT_URL?.trim() || "https://t.me/ChannelScopeeBot").replace(/\/+$/, "");
}

function botStartUrl(botBase: string, payload: string): string {
  const separator = botBase.includes("?") ? "&" : "?";
  return `${botBase}${separator}start=${encodeURIComponent(payload)}`;
}

export function formatChannelCard(
  data: ChannelSnapshotData,
  kitUrl: string,
  source: "live" | "cache",
  pro = false,
  options: ChannelCardOptions = {},
): string {
  const { snapshot, stats } = data;

  const subscribersText =
    snapshot.subscribers !== null
      ? snapshot.subscribersRaw
        ? `${snapshot.subscribersRaw} (${formatCount(snapshot.subscribers)})`
        : formatCount(snapshot.subscribers)
      : "—";

  const avgViewsText = stats.avgViews === null ? "—" : formatCount(stats.avgViews);
  const coverageText = `${(stats.viewsCoverageRate * 100).toFixed(1)}%`;
  const updateLabel = formatUtcTimestamp(snapshot.capturedAt);
  const sourceLabel = source === "live" ? " (تحديث مباشر)" : "";

  const lines = [
    `📊 <b>${escapeHtml(snapshot.title)}</b> — @${escapeHtml(data.channel.username)}`,
    "",
    `👥 المشتركون: ${escapeHtml(subscribersText)}`,
    `👀 متوسط المشاهدات: ${avgViewsText}`,
    `📝 المنشورات المحللة: ${formatCount(snapshot.postsCount)}`,
    `📈 تغطية المشاهدات: ${coverageText}`,
    `🕒 آخر تحديث: ${updateLabel}${sourceLabel}`,
  ];

  if (snapshot.postsCount === 0) {
    lines.push("", "ℹ️ لا توجد منشورات عامة ظاهرة حاليًا.");
  }

  lines.push(
    "",
    pro
      ? `🔗 <a href="${escapeHtml(kitUrl)}">صفحة Media Kit (بدون علامة مائية — Pro)</a>`
      : `🔗 <a href="${escapeHtml(kitUrl)}">صفحة Media Kit المجانية (بعلامة مائية)</a>`,
  );

  if (options.verified) {
    lines.push("✅ <b>ملكية موثّقة:</b> تم التحقق من ملكية هذه القناة عبر ChannelScope.");
  }

  if (options.botBase) {
    const username = data.channel.username;
    lines.push(
      `📣 <a href="${escapeHtml(botStartUrl(options.botBase, `ads_${username}`))}">أعلن في هذه القناة</a> · ` +
        `💰 <a href="${escapeHtml(botStartUrl(options.botBase, `monetize_${username}`))}">هذه قناتك؟ سجّلها</a>`,
    );
  }

  return lines.join("\n");
}

export function formatDepositMessage(address: string, derivationPath: string): string {
  return [
    "✅ <b>عنوان الإيداع الدائم الخاص بك</b>",
    "",
    `<code>${escapeHtml(address)}</code>`,
    "",
    "💎 خطة Pro: <b>10 USDT</b> شهريًا",
    `⚠️ <b>${escapeHtml(BEP20_WARNING_TEXT)}</b>`,
    "",
    "• أرسل USDT على شبكة BNB Smart Chain (BEP20) فقط.",
    "• 11 USDT = 10 USDT للاشتراك + 1 USDT لتغطية رسوم السحب.",
    "• هذا العنوان دائم ولا يتغير؛ لا ترسل عليه أي عملة أخرى أو من شبكة أخرى.",
    `• مسار الاشتقاق: <code>${escapeHtml(derivationPath)}</code>`,
    "• يتم تفعيل Pro بعد تأكيد الدفعة على البلوكتشين.",
  ].join("\n");
}

function upgradeKeyboard(
  kitUrl: string,
  shareUrl: string,
): NonNullable<SendMessagePayload["reply_markup"]> {
  return {
    inline_keyboard: [
      [{ text: UPGRADE_BUTTON_TEXT, callback_data: UPGRADE_CALLBACK_DATA }],
      [
        { text: "🔗 فتح Media Kit", url: kitUrl },
        { text: "📊 قناة الترتيب اليومي", url: RANKING_CHANNEL_URL },
      ],
      [{ text: "📤 شارك Media Kit", url: shareUrl }],
    ],
  };
}

function startKeyboard(baseUrl: string): NonNullable<SendMessagePayload["reply_markup"]> {
  return {
    inline_keyboard: [
      [
        { text: "📣 أعلن في قنوات الكريبتو", callback_data: "v:ads" },
        { text: "💰 اربح من قناتك", callback_data: "v:monetize" },
      ],
      [
        { text: "🌐 موقع ChannelScope", url: `${baseUrl.replace(/\/+$/, "")}/` },
        { text: "📊 قناة الترتيب اليومي", url: RANKING_CHANNEL_URL },
      ],
    ],
  };
}

async function sendText(deps: BotDeps, chatId: number, text: string): Promise<void> {
  await deps.telegram.sendMessage({
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function handleChannelRequest(
  usernameInput: string,
  message: TelegramMessage,
  deps: BotDeps,
  now: Date,
): Promise<void> {
  const chatId = message.chat.id;
  const username = usernameInput.toLowerCase();
  const baseUrl = deps.baseUrl.replace(/\/+$/, "");
  const maxAgeHours = snapshotMaxAgeHours(deps.env);

  let data: ChannelSnapshotData | null = null;
  let source: "live" | "cache" = "cache";

  try {
    data = await getLatestChannelSnapshot(deps.db, username);
  } catch (error) {
    console.error("D1 read failed in channel card:", errorMessage(error));
    await sendText(deps, chatId, INTERNAL_ERROR_MESSAGE);
    return;
  }

  const fresh = data !== null && isSnapshotFresh(data.snapshot.capturedAt, now, maxAgeHours);

  if (!fresh) {
    const live = await fetchPublicChannel(username, deps.fetchImpl ?? fetch);

    if (live.kind !== "parsed") {
      await sendText(deps, chatId, SOURCE_UNAVAILABLE_MESSAGE);
      return;
    }

    if (live.parsed.status === "not_public_or_missing") {
      await sendText(deps, chatId, NOT_PUBLIC_MESSAGE);
      return;
    }

    if (live.parsed.status === "shape_changed" || !live.parsed.title) {
      console.error("Fail-Closed in bot channel card:", live.parsed.issue ?? "missing title");
      await sendText(deps, chatId, SHAPE_CHANGED_MESSAGE);
      return;
    }

    source = "live";
    try {
      await saveChannelSnapshot(deps.db, {
        username,
        title: live.parsed.title,
        subscribers: live.parsed.subscribers,
        subscribersRaw: live.parsed.subscribersRaw,
        posts: live.parsed.posts,
        capturedAt: now.toISOString(),
        runId: `live-${globalThis.crypto.randomUUID()}`,
        source: "t.me/s",
        gateVerdict: null,
      });
      data = await getLatestChannelSnapshot(deps.db, username);
    } catch (error) {
      console.error("D1 write failed in channel card:", errorMessage(error));
      await sendText(deps, chatId, INTERNAL_ERROR_MESSAGE);
      return;
    }
  }

  if (!data) {
    await sendText(deps, chatId, INTERNAL_ERROR_MESSAGE);
    return;
  }

  let pro = false;
  try {
    pro = await isChannelPro(deps.db, data.channel.id, now.toISOString());
  } catch (error) {
    console.error("D1 Pro lookup failed in channel card:", errorMessage(error));
    pro = false;
  }

  let verified = false;
  try {
    verified = await isChannelVerified(deps.db, username);
  } catch (error) {
    console.error("D1 verified lookup failed in channel card:", errorMessage(error));
    verified = false;
  }

  const kitUrl = `${baseUrl}/kit/${username}`;
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(kitUrl)}&text=${encodeURIComponent(`Media Kit قناة ${data.snapshot.title} على ChannelScope`)}`;
  const proAvailable = Boolean(deps.env.BEP20_XPUB?.trim());
  await deps.telegram.sendMessage({
    chat_id: chatId,
    text: formatChannelCard(data, kitUrl, source, pro, { verified, botBase: botBaseUrl(deps.env) }),
    parse_mode: "HTML",
    ...(proAvailable ? { reply_markup: upgradeKeyboard(kitUrl, shareUrl) } : {}),
  });
}

async function handleLinkCommand(
  argument: string,
  message: TelegramMessage,
  deps: BotDeps,
  now: Date,
): Promise<void> {
  if (!message.from) return;
  const chatId = message.chat.id;
  const normalized = normalizeChannelUsername(argument);
  if (!normalized) {
    await sendText(deps, chatId, "أرسل الأمر بالشكل: <code>/link @channel</code> (قناة عامة تظهر في القناة).");
    return;
  }

  try {
    const profile = profileOf(message.from);
    const userId = (await getUserIdByTelegramId(deps.db, message.from.id)) ??
      (await upsertUser(deps.db, profile, now.toISOString()));
    const pro = await isUserPro(deps.db, userId, now.toISOString());
    if (!pro) {
      const proAvailable = Boolean(deps.env.BEP20_XPUB?.trim());
      await sendText(
        deps,
        chatId,
        proAvailable
          ? "🔒 ربط قناة بـ Media Kit بدون علامة مائية متاح لمشتركي Pro النشطين.\nاضغط زر «ترقية إلى Pro (10 USDT)» في بطاقة القناة للحصول على عنوان الإيداع."
          : "🔒 ربط قناة بـ Media Kit بدون علامة مائية متاح لمشتركي Pro النشطين.\n💎 الاشتراك في Pro غير مفعّل حاليًا؛ تابعنا قريبًا.",
      );
      return;
    }

    const link = await linkChannelToUser(deps.db, normalized, userId, now.toISOString());
    if (!link) {
      await sendText(
        deps,
        chatId,
        `لم أجد بيانات محفوظة للقناة @${escapeHtml(normalized)} بعد.\nأرسل <code>@${escapeHtml(normalized)}</code> أولًا لتجهيز بطاقتها ثم أعد <code>/link @${escapeHtml(normalized)}</code>.`,
      );
      return;
    }
    await sendText(
      deps,
      chatId,
      `✅ تم ربط @${escapeHtml(normalized)} بحسابك.\nستظهر صفحة Media Kit لهذه القناة بدون علامة مائية طالما اشتراك Pro نشط.`,
    );
  } catch (error) {
    console.error("Link command failed:", errorMessage(error));
    await sendText(deps, chatId, INTERNAL_ERROR_MESSAGE);
  }
}

async function handleMessage(message: TelegramMessage, deps: BotDeps, now: Date): Promise<void> {
  if (!message.from) return;
  const text = (message.text ?? "").trim();
  if (!text) {
    await sendText(deps, message.chat.id, INVALID_CHANNEL_MESSAGE);
    return;
  }

  // Record/refresh the Telegram user; a transient D1 error must not block /start help.
  try {
    await upsertUser(deps.db, profileOf(message.from), now.toISOString());
  } catch (error) {
    console.error("D1 user upsert failed:", errorMessage(error));
  }

  const startMatch = text.match(/^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]{1,64}))?\s*$/i);
  if (startMatch) {
    const payload = startMatch[1] ?? "";
    const lowerPayload = payload.toLowerCase();

    // A new /start always abandons any in-progress validation conversation.
    try {
      await clearValidationSession(deps.db, message.from.id);
    } catch (error) {
      console.error("D1 validation session cleanup failed on /start:", errorMessage(error));
    }
    try {
      await recordValidationEvent(
        deps.db,
        {
          eventName: "bot_start",
          source: payload ? `start:${payload}` : "start:menu",
          telegramUserId: message.from.id,
        },
        now.toISOString(),
      );
    } catch (error) {
      console.error("D1 bot_start event insert failed:", errorMessage(error));
    }

    if (lowerPayload === "ads" || lowerPayload.startsWith("ads_")) {
      const prefilled = lowerPayload.startsWith("ads_") ? payload.slice("ads_".length) : null;
      await startAdvertiserFlow(
        message.from,
        message.chat.id,
        deps,
        now,
        prefilled,
        prefilled ? "start:ads_channel" : "start:ads",
      );
      return;
    }
    if (lowerPayload === "monetize" || lowerPayload.startsWith("monetize_")) {
      const prefilled =
        lowerPayload.startsWith("monetize_") ? payload.slice("monetize_".length).toLowerCase() : null;
      await startMonetizeFlow(
        message.from,
        message.chat.id,
        deps,
        now,
        prefilled,
        prefilled ? "start:monetize_channel" : "start:monetize",
      );
      return;
    }
    if (lowerPayload.startsWith("claim_")) {
      await startClaimFlow(
        message.from,
        message.chat.id,
        deps,
        now,
        payload.slice("claim_".length),
        "start:claim_channel",
      );
      return;
    }
    if (lowerPayload.startsWith("ch_")) {
      const deepLinkChannel = normalizeChannelUsername(payload.slice(3));
      if (deepLinkChannel) {
        await handleChannelRequest(deepLinkChannel, message, deps, now);
        return;
      }
    }
    await deps.telegram.sendMessage({
      chat_id: message.chat.id,
      text: START_MESSAGE,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: startKeyboard(deps.baseUrl),
    });
    return;
  }

  const cancelMatch = text.match(/^\/cancel(?:@[A-Za-z0-9_]+)?\s*$/i);
  if (cancelMatch) {
    try {
      await clearValidationSession(deps.db, message.from.id);
    } catch (error) {
      console.error("D1 validation session cleanup failed on /cancel:", errorMessage(error));
    }
    await sendText(deps, message.chat.id, "تم إلغاء أي عملية جارية. أرسل /start للبدء من جديد.");
    return;
  }

  const linkMatch = text.match(/^\/link(?:@[A-Za-z0-9_]+)?(?:\s+(.+))?$/i);
  if (linkMatch) {
    await handleLinkCommand((linkMatch[1] ?? "").trim(), message, deps, now);
    return;
  }

  if (text.startsWith("/")) {
    await sendText(deps, message.chat.id, UNKNOWN_COMMAND_MESSAGE);
    return;
  }

  // Active validation flows consume free-text answers before channel lookup.
  try {
    const consumed = await continueValidationText(text, message, deps, now);
    if (consumed) return;
  } catch (error) {
    console.error("Validation text continuation failed:", errorMessage(error));
    await sendText(deps, message.chat.id, INTERNAL_ERROR_MESSAGE);
    return;
  }

  const normalized = normalizeChannelUsername(text);
  if (!normalized) {
    await sendText(deps, message.chat.id, INVALID_CHANNEL_MESSAGE);
    return;
  }

  await handleChannelRequest(normalized, message, deps, now);
}

async function handleUpgradeCallback(callback: TelegramCallbackQuery, deps: BotDeps, now: Date): Promise<void> {
  const chatId = callback.message?.chat.id ?? callback.from.id;

  try {
    const xpub = deps.env.BEP20_XPUB?.trim();
    if (!xpub) throw new Error("BEP20_XPUB is not configured");

    const deposit = await getOrCreateDepositAddress(deps.db, xpub, profileOf(callback.from), now.toISOString());

    await deps.telegram.answerCallbackQuery({
      callback_query_id: callback.id,
      text: deposit.created ? "تم تجهيز عنوان الإيداع الدائم" : "عنوان الإيداع الدائم جاهز",
    });

    await deps.telegram.sendMessage({
      chat_id: chatId,
      text: formatDepositMessage(deposit.address, deposit.derivationPath),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  } catch (error) {
    console.error("Pro upgrade callback failed:", errorMessage(error));
    await deps.telegram
      .answerCallbackQuery({
        callback_query_id: callback.id,
        text: "تعذر تجهيز عنوان الإيداع حاليًا",
        show_alert: true,
      })
      .catch(() => undefined);
    await deps.telegram
      .sendMessage({
        chat_id: chatId,
        text: "⚠️ تعذر تجهيز عنوان الإيداع حاليًا. حاول لاحقًا أو أرسل /start.",
        parse_mode: "HTML",
        disable_web_page_preview: true,
      })
      .catch(() => undefined);
  }
}

export async function processTelegramUpdate(update: TelegramUpdate, deps: BotDeps): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();

  if (update.inline_query) {
    await handleInlineQuery(update.inline_query, deps);
    return;
  }

  if (update.message) {
    await handleMessage(update.message, deps, now);
    return;
  }

  if (update.callback_query) {
    const callback = update.callback_query;
    if (callback.data === UPGRADE_CALLBACK_DATA) {
      await handleUpgradeCallback(callback, deps, now);
      return;
    }
    if (callback.data?.startsWith("v:")) {
      await handleValidationCallback(callback, deps, now);
      return;
    }
    await deps.telegram
      .answerCallbackQuery({ callback_query_id: callback.id, text: "زر غير معروف" })
      .catch(() => undefined);
  }
}
