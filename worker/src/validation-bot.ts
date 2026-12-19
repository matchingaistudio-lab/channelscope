import { normalizeChannelUsername } from "../../scraper/parse.ts";
import type { BotDeps } from "./bot.ts";
import { escapeHtml, formatCount } from "./html.ts";
import type {
  InlineKeyboardButton,
  SendMessagePayload,
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUser,
} from "./telegram.ts";
import {
  ADVERTISER_BUDGETS,
  OWNER_PAID_OPTIONS,
  OWNER_PRICE_TIERS,
  clearValidationSession,
  getTopChannelOptions,
  getTrackedChannelSubscribers,
  getValidationSession,
  insertValidationLead,
  markPendingClaimVerified,
  recordValidationEvent,
  saveValidationSession,
  type ChannelOption,
  type ValidationEventName,
  type ValidationLeadStatus,
  type ValidationSession,
} from "./validation.ts";

/**
 * Bot flows for the 10-day dual validation (Day 6).
 *
 * - Advertisers: project -> channel/package -> budget -> confirm (`advertiser` lead).
 * - Channel owners: channel -> paid status -> expected price -> confirm (`owner` lead).
 * - Ownership claim: public code post check via t.me/s (`claim` lead).
 *
 * No payments, custody, or message content are involved.
 */

type ReplyMarkup = NonNullable<SendMessagePayload["reply_markup"]>;

const TRIAL_NOTE = "🧪 <b>تجربة 10 أيام:</b> نسجّل الطلبات والاهتمام فقط — لا يوجد دفع الآن.";
const RANKING_URL = "https://t.me/ChannelScopeRanking";
const CLAIM_FETCH_TIMEOUT_MS = 15_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanAnswer(value: string, maxLength: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > maxLength ? collapsed.slice(0, maxLength) : collapsed;
}

function displayUsername(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "—";
}

function cancelRow(): InlineKeyboardButton[] {
  return [{ text: "✖️ إلغاء", callback_data: "v:cancel" }];
}

function siteBase(deps: BotDeps): string {
  return deps.baseUrl.replace(/\/+$/, "");
}

async function sendHtml(
  deps: BotDeps,
  chatId: number,
  text: string,
  replyMarkup?: ReplyMarkup,
): Promise<void> {
  await deps.telegram.sendMessage({
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

async function recordEventSafe(
  deps: BotDeps,
  input: {
    eventName: ValidationEventName;
    source?: string | null;
    telegramUserId?: number | null;
    metadata?: Record<string, unknown> | null;
  },
  now: Date,
): Promise<void> {
  try {
    await recordValidationEvent(deps.db, input, now.toISOString());
  } catch (error) {
    // Analytics must never break a lead flow.
    console.error("Validation event insert failed:", errorMessage(error));
  }
}

function botUsername(deps: BotDeps): string | null {
  const raw = deps.env.TELEGRAM_BOT_URL?.trim() ?? "";
  const match = raw.match(/^https?:\/\/t\.me\/([A-Za-z0-9_]{4,32})\/?$/i);
  return match ? match[1] : null;
}

function botStartLink(deps: BotDeps, payload: string): string | null {
  const username = botUsername(deps);
  if (!username) return null;
  return `https://t.me/${username}?start=${encodeURIComponent(payload)}`;
}

export function generateClaimCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let suffix = "";
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `CS-${suffix}`;
}

// ---------------------------------------------------------------------------
// Advertiser flow
// ---------------------------------------------------------------------------

export async function startAdvertiserFlow(
  user: TelegramUser,
  chatId: number,
  deps: BotDeps,
  now: Date,
  prefilledChannel: string | null,
  source: string,
): Promise<void> {
  const normalizedPrefill = prefilledChannel ? normalizeChannelUsername(prefilledChannel) : null;
  const channel = normalizedPrefill ? normalizedPrefill.toLowerCase() : null;
  const answers: Record<string, unknown> = {};
  if (channel) {
    answers.channel_username = channel;
    answers.package_label = `@${channel}`;
  }

  await saveValidationSession(
    deps.db,
    {
      telegramUserId: user.id,
      flow: "ads",
      step: "awaiting_project",
      answers,
      source,
      channelUsername: channel,
      verificationCode: null,
    },
    now.toISOString(),
  );
  await recordEventSafe(
    deps,
    {
      eventName: "flow_started",
      source,
      telegramUserId: user.id,
      metadata: { flow: "ads", prefilled: Boolean(channel) },
    },
    now,
  );

  const channelLine = channel ? `\n📢 القناة المختارة: <b>@${escapeHtml(channel)}</b>` : "";
  await sendHtml(
    deps,
    chatId,
    `📣 <b>طلب حجز إعلان — ChannelScope</b>\n${TRIAL_NOTE}${channelLine}\n\n` +
      `✍️ <b>ما اسم مشروعك أو منتجك؟</b>\nأرسل وصفًا قصيرًا في رسالة واحدة (مثال: منصة تداول، محفظة، كورس تعليمي).`,
    { inline_keyboard: [cancelRow()] },
  );
}

async function sendAdvertiserChannelQuestion(deps: BotDeps, chatId: number): Promise<void> {
  let options: ChannelOption[] = [];
  try {
    options = await getTopChannelOptions(deps.db, 6);
  } catch (error) {
    console.error("Failed to load top channels for advertiser flow:", errorMessage(error));
  }

  const keyboard: InlineKeyboardButton[][] = [];
  for (let index = 0; index < options.length; index += 2) {
    keyboard.push(
      options.slice(index, index + 2).map((option) => ({
        text: `@${option.username} · ${formatCount(option.subscribers)}`,
        callback_data: `v:ads:ch:${option.username}`,
      })),
    );
  }
  if (options.length > 0) {
    const total = options.reduce((sum, option) => sum + option.subscribers, 0);
    keyboard.push([
      {
        text: `🎯 باقة أفضل ${options.length} قنوات (${formatCount(total)}+ مشترك)`,
        callback_data: "v:ads:ch:bundle",
      },
    ]);
  } else {
    keyboard.push([{ text: "🎯 باقة القنوات الكبرى", callback_data: "v:ads:ch:bundle" }]);
  }
  keyboard.push(cancelRow());

  await sendHtml(
    deps,
    chatId,
    "📢 <b>اختر القناة أو الباقة التي تهمك:</b>\nيمكنك أيضًا كتابة <code>@channel</code> يدويًا.",
    { inline_keyboard: keyboard },
  );
}

async function sendAdvertiserBudgetQuestion(
  deps: BotDeps,
  chatId: number,
  packageLabel: string,
): Promise<void> {
  const keyboard: InlineKeyboardButton[][] = [];
  for (let index = 0; index < ADVERTISER_BUDGETS.length; index += 2) {
    keyboard.push(
      ADVERTISER_BUDGETS.slice(index, index + 2).map((tier) => ({
        text: tier.label,
        callback_data: `v:ads:b:${tier.id}`,
      })),
    );
  }
  keyboard.push(cancelRow());

  await sendHtml(
    deps,
    chatId,
    `💵 <b>ما الميزانية التقريبية لحملتك الإعلانية؟</b>\nالقناة/الباقة: <b>${escapeHtml(packageLabel)}</b>`,
    { inline_keyboard: keyboard },
  );
}

async function sendAdvertiserConfirm(deps: BotDeps, chatId: number, session: ValidationSession): Promise<void> {
  const project = displayUsername(session.answers.project);
  const packageLabel = displayUsername(session.answers.package_label);
  const budgetLabel = displayUsername(session.answers.budget_label);

  await sendHtml(
    deps,
    chatId,
    `📋 <b>ملخص طلب الإعلان</b>\n` +
      `• المشروع: ${escapeHtml(project)}\n` +
      `• القناة/الباقة: ${escapeHtml(packageLabel)}\n` +
      `• الميزانية: ${escapeHtml(budgetLabel)}\n\n` +
      `${TRIAL_NOTE}\nهل أرسل الطلب؟`,
    {
      inline_keyboard: [
        [{ text: "✅ تأكيد الطلب", callback_data: "v:ads:ok" }],
        [
          { text: "✏️ إعادة البدء", callback_data: "v:restart:ads" },
          { text: "✖️ إلغاء", callback_data: "v:cancel" },
        ],
      ],
    },
  );
}

async function completeAdvertiserLead(
  user: TelegramUser,
  chatId: number,
  deps: BotDeps,
  now: Date,
  session: ValidationSession,
): Promise<void> {
  const project = displayUsername(session.answers.project);
  const packageLabel = displayUsername(session.answers.package_label);
  const budgetId = typeof session.answers.budget_id === "string" ? session.answers.budget_id : "";
  const budget = ADVERTISER_BUDGETS.find((tier) => tier.id === budgetId);
  const budgetLabel = budget?.label ?? displayUsername(session.answers.budget_label);
  if (!budget) {
    await clearValidationSession(deps.db, user.id);
    await sendHtml(deps, chatId, "⏳ انتهت صلاحية الخطوة. أرسل /start للبدء من جديد.");
    return;
  }

  const qualified = budget.qualified;
  const status: ValidationLeadStatus = qualified ? "qualified" : "new";
  const channelUsername =
    typeof session.answers.channel_username === "string" ? session.answers.channel_username : null;
  const answers: Record<string, unknown> = {
    project,
    package_label: packageLabel,
    channel_username: channelUsername,
    budget_id: budget.id,
    budget_label: budget.label,
    qualified,
  };
  const summary = `معلن | مشروع: ${project} | ${packageLabel} | ميزانية: ${budget.label}`;

  const leadId = await insertValidationLead(
    deps.db,
    {
      leadType: "advertiser",
      telegramUserId: user.id,
      telegramUsername: user.username ?? null,
      channelUsername,
      source: session.source,
      status,
      answers,
      summary,
    },
    now.toISOString(),
  );
  await clearValidationSession(deps.db, user.id);
  await recordEventSafe(
    deps,
    {
      eventName: "lead_completed",
      source: session.source,
      telegramUserId: user.id,
      metadata: { lead_type: "advertiser", qualified, budget_id: budget.id },
    },
    now,
  );

  const nextLine = qualified
    ? "ميزانيتك ضمن نطاق العروض المدعومة. سنراجع الطلب ونرتّب لك عرضًا من القنوات المناسبة."
    : "الميزانية الحالية أقل من $100. سنراجع الطلب ونقترح عليك أنسب بداية.";
  await sendHtml(
    deps,
    chatId,
    `✅ <b>تم تسجيل طلبك رقم #${leadId}</b>\n\n` +
      `• المشروع: ${escapeHtml(project)}\n` +
      `• القناة/الباقة: ${escapeHtml(packageLabel)}\n` +
      `• الميزانية: ${escapeHtml(budget.label)}\n\n` +
      `${nextLine}\n${TRIAL_NOTE}`,
    {
      inline_keyboard: [
        [
          { text: "📊 ترتيب أفضل القنوات", url: `${siteBase(deps)}/` },
          { text: "🌐 صفحة المعلنين", url: `${siteBase(deps)}/ads/` },
        ],
      ],
    },
  );
}

// ---------------------------------------------------------------------------
// Channel owner flow
// ---------------------------------------------------------------------------

function ownerChannelLine(channel: string, subscribers: number | null): string {
  const subs = subscribers !== null ? ` · ${formatCount(subscribers)} مشترك` : "";
  return `📢 القناة: <b>@${escapeHtml(channel)}</b>${subs}`;
}

export async function startMonetizeFlow(
  user: TelegramUser,
  chatId: number,
  deps: BotDeps,
  now: Date,
  prefilledChannel: string | null,
  source: string,
): Promise<void> {
  const normalizedPrefill = prefilledChannel ? normalizeChannelUsername(prefilledChannel) : null;
  const channel = normalizedPrefill ? normalizedPrefill.toLowerCase() : null;
  const answers: Record<string, unknown> = {};
  let subscribers: number | null = null;
  if (channel) {
    answers.channel_username = channel;
    try {
      subscribers = await getTrackedChannelSubscribers(deps.db, channel);
    } catch (error) {
      console.error("Failed to load subscriber count for owner flow:", errorMessage(error));
    }
    answers.subscribers = subscribers;
  }

  await saveValidationSession(
    deps.db,
    {
      telegramUserId: user.id,
      flow: "monetize",
      step: channel ? "awaiting_paid" : "awaiting_channel",
      answers,
      source,
      channelUsername: channel,
      verificationCode: null,
    },
    now.toISOString(),
  );
  await recordEventSafe(
    deps,
    {
      eventName: "flow_started",
      source,
      telegramUserId: user.id,
      metadata: { flow: "monetize", prefilled: Boolean(channel) },
    },
    now,
  );

  if (channel) {
    await sendOwnerPaidQuestion(deps, chatId, channel, subscribers);
    return;
  }

  await sendHtml(
    deps,
    chatId,
    `💰 <b>تحقيق الدخل من قناتك — ChannelScope</b>\n${TRIAL_NOTE}\n\n` +
      `📢 <b>ما معرف قناتك العامة؟</b>\nأرسله بالشكل <code>@channel</code> أو الصق رابط <code>t.me/channel</code>.`,
    { inline_keyboard: [cancelRow()] },
  );
}

async function sendOwnerPaidQuestion(
  deps: BotDeps,
  chatId: number,
  channel: string,
  subscribers: number | null,
): Promise<void> {
  await sendHtml(
    deps,
    chatId,
    `💳 <b>هل تبيع اشتراكًا مدفوعًا (VIP/خاص) حاليًا؟</b>\n${ownerChannelLine(channel, subscribers)}`,
    {
      inline_keyboard: [
        ...OWNER_PAID_OPTIONS.map((option) => [
          { text: option.label, callback_data: `v:mon:paid:${option.id}` },
        ]),
        cancelRow(),
      ],
    },
  );
}

async function sendOwnerPriceQuestion(deps: BotDeps, chatId: number, channel: string): Promise<void> {
  const keyboard: InlineKeyboardButton[][] = [];
  for (let index = 0; index < OWNER_PRICE_TIERS.length; index += 2) {
    keyboard.push(
      OWNER_PRICE_TIERS.slice(index, index + 2).map((tier) => ({
        text: tier.label,
        callback_data: `v:mon:price:${tier.id}`,
      })),
    );
  }
  keyboard.push(cancelRow());
  await sendHtml(
    deps,
    chatId,
    `💵 <b>كم تتوقع أن يكون سعر الاشتراك الشهري المناسب لجمهورك؟</b>\n@${escapeHtml(channel)}`,
    { inline_keyboard: keyboard },
  );
}

async function sendOwnerConfirm(deps: BotDeps, chatId: number, session: ValidationSession): Promise<void> {
  const channel = session.channelUsername ?? "—";
  const subscribers =
    typeof session.answers.subscribers === "number" ? session.answers.subscribers : null;
  const currentlyPaid = session.answers.currently_paid === true;
  const paidLabel = displayUsername(session.answers.paid_label);
  const priceLabel = displayUsername(session.answers.price_label);

  await sendHtml(
    deps,
    chatId,
    `📋 <b>ملخص طلبك</b>\n` +
      `• القناة: @${escapeHtml(channel)}${subscribers !== null ? ` · ${formatCount(subscribers)} مشترك` : ""}\n` +
      `• اشتراك مدفوع حاليًا: ${currentlyPaid ? "نعم" : "لا"} (${escapeHtml(paidLabel)})\n` +
      `• السعر المتوقع: ${escapeHtml(priceLabel)}\n\n` +
      `${TRIAL_NOTE}\nهل نسجّل اهتمامك؟`,
    {
      inline_keyboard: [
        [{ text: "✅ تأكيد وتسجيل الاهتمام", callback_data: "v:mon:ok" }],
        [
          { text: "✏️ إعادة البدء", callback_data: "v:restart:monetize" },
          { text: "✖️ إلغاء", callback_data: "v:cancel" },
        ],
      ],
    },
  );
}

async function completeOwnerLead(
  user: TelegramUser,
  chatId: number,
  deps: BotDeps,
  now: Date,
  session: ValidationSession,
): Promise<void> {
  const channel = session.channelUsername;
  const priceId = typeof session.answers.price_id === "string" ? session.answers.price_id : "";
  const price = OWNER_PRICE_TIERS.find((tier) => tier.id === priceId);
  if (!channel || !price) {
    await clearValidationSession(deps.db, user.id);
    await sendHtml(deps, chatId, "⏳ انتهت صلاحية الخطوة. أرسل /start للبدء من جديد.");
    return;
  }

  const subscribers =
    typeof session.answers.subscribers === "number" ? session.answers.subscribers : null;
  const currentlyPaid = session.answers.currently_paid === true;
  const interested = session.answers.interested !== false;
  const paidLabel =
    typeof session.answers.paid_label === "string" ? session.answers.paid_label : currentlyPaid ? "نعم" : "لا";
  const answers: Record<string, unknown> = {
    channel_username: channel,
    subscribers,
    currently_paid: currentlyPaid,
    interested,
    paid_id: session.answers.paid_id ?? null,
    paid_label: paidLabel,
    price_id: price.id,
    price_label: price.label,
  };
  const summary =
    `صاحب قناة | @${channel} | مشتركين: ${subscribers ?? "—"} | ` +
    `يبيع اشتراكًا حاليًا: ${currentlyPaid ? "نعم" : "لا"} | سعر متوقع: ${price.label}`;

  const leadId = await insertValidationLead(
    deps.db,
    {
      leadType: "owner",
      telegramUserId: user.id,
      telegramUsername: user.username ?? null,
      channelUsername: channel,
      source: session.source,
      status: "qualified",
      answers,
      summary,
    },
    now.toISOString(),
  );
  await clearValidationSession(deps.db, user.id);
  await recordEventSafe(
    deps,
    {
      eventName: "lead_completed",
      source: session.source,
      telegramUserId: user.id,
      metadata: { lead_type: "owner", currently_paid: currentlyPaid, interested },
    },
    now,
  );

  await sendHtml(
    deps,
    chatId,
    `✅ <b>تم تسجيل اهتمامك رقم #${leadId}</b>\n\n` +
      `• القناة: @${escapeHtml(channel)}\n` +
      `• السعر المتوقع: ${escapeHtml(price.label)}\n\n` +
      `الخطوة التالية (اختيارية): وثّق ملكية القناة بكود منشور قصير لتسريع مراجعتك.\n${TRIAL_NOTE}`,
    {
      inline_keyboard: [
        [{ text: "🔐 توثيق ملكية القناة الآن", callback_data: `v:cs:${channel}` }],
        [
          { text: "🌐 صفحة أصحاب القنوات", url: `${siteBase(deps)}/monetize/` },
          { text: "📊 ترتيب القنوات", url: `${siteBase(deps)}/` },
        ],
      ],
    },
  );
}

// ---------------------------------------------------------------------------
// Ownership claim flow
// ---------------------------------------------------------------------------

export async function startClaimFlow(
  user: TelegramUser,
  chatId: number,
  deps: BotDeps,
  now: Date,
  usernameInput: string,
  source: string,
): Promise<void> {
  const normalizedInput = normalizeChannelUsername(usernameInput);
  const channel = normalizedInput ? normalizedInput.toLowerCase() : null;
  if (!channel) {
    await sendHtml(
      deps,
      chatId,
      "لم أتعرف على معرف قناة صالح. أرسل الأمر بالشكل <code>/start claim_@channel</code> أو استخدم زر توثيق الملكية.",
    );
    return;
  }

  const code = generateClaimCode();
  const nowIso = now.toISOString();
  const leadId = await insertValidationLead(
    deps.db,
    {
      leadType: "claim",
      telegramUserId: user.id,
      telegramUsername: user.username ?? null,
      channelUsername: channel,
      source,
      status: "pending",
      answers: { channel_username: channel, code },
      summary: `توثيق ملكية @${channel} — كود ${code}`,
    },
    nowIso,
  );

  await saveValidationSession(
    deps.db,
    {
      telegramUserId: user.id,
      flow: "claim",
      step: "awaiting_check",
      answers: { code, lead_id: leadId },
      source,
      channelUsername: channel,
      verificationCode: code,
    },
    nowIso,
  );
  await recordEventSafe(
    deps,
    {
      eventName: "claim_code_issued",
      source,
      telegramUserId: user.id,
      metadata: { channel_username: channel },
    },
    now,
  );

  await sendHtml(
    deps,
    chatId,
    `🔐 <b>توثيق ملكية @${escapeHtml(channel)}</b>\n\n` +
      `انشر هذه الرسالة مؤقتًا في قناتك (منشور عام):\n` +
      `<code>أنا أستلم صفحة قناتي على ChannelScope — كود التوثيق: ${escapeHtml(code)}</code>\n\n` +
      `ثم اضغط زر «تحققت — تحقق الآن».\n` +
      `• يجب أن تكون القناة عامة ويظهر المنشور في <code>t.me/s/${escapeHtml(channel)}</code>.\n` +
      `• يمكنك حذف المنشور بعد نجاح التوثيق.`,
    {
      inline_keyboard: [
        [{ text: "✅ تحققت — تحقق الآن", callback_data: "v:claim:check" }],
        [{ text: "✖️ إلغاء", callback_data: "v:cancel" }],
      ],
    },
  );
}

async function fetchPublicChannelHtml(username: string, deps: BotDeps): Promise<string | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`https://t.me/s/${username}`, {
      redirect: "follow",
      signal: AbortSignal.timeout(CLAIM_FETCH_TIMEOUT_MS),
      headers: {
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.9",
        "user-agent": "ChannelScopeBot/0.3 (ownership check)",
      },
    });
    if (!response.ok) return null;
    return await response.text();
  } catch (error) {
    console.error("Claim verification fetch failed:", errorMessage(error));
    return null;
  }
}

async function checkClaim(
  user: TelegramUser,
  chatId: number,
  deps: BotDeps,
  now: Date,
  session: ValidationSession,
  ack: (text?: string, showAlert?: boolean) => Promise<void>,
): Promise<void> {
  const channel = session.channelUsername;
  const code = session.verificationCode;
  if (!channel || !code) {
    await clearValidationSession(deps.db, user.id);
    await ack("انتهت الجلسة");
    await sendHtml(deps, chatId, "⏳ انتهت صلاحية التوثيق. أرسل /start للبدء من جديد.");
    return;
  }

  await ack("جارٍ التحقق من القناة...");
  const html = await fetchPublicChannelHtml(channel, deps);
  if (html === null) {
    await sendHtml(
      deps,
      chatId,
      `⚠️ تعذّر قراءة الصفحة العامة <code>t.me/s/${escapeHtml(channel)}</code> الآن. حاول بعد قليل.`,
      {
        inline_keyboard: [
          [{ text: "🔄 أعد المحاولة", callback_data: "v:claim:check" }],
          [{ text: "✖️ إلغاء", callback_data: "v:cancel" }],
        ],
      },
    );
    return;
  }

  const verified = html.includes(code);
  if (!verified) {
    await sendHtml(
      deps,
      chatId,
      `🔎 لم أجد الكود بعد في آخر منشورات <code>t.me/s/${escapeHtml(channel)}</code>.\n` +
        `تأكد أن المنشور عام ويحتوي الكود كاملًا، ثم اضغط «أعد المحاولة».`,
      {
        inline_keyboard: [
          [{ text: "🔄 أعد المحاولة", callback_data: "v:claim:check" }],
          [{ text: "✖️ إلغاء", callback_data: "v:cancel" }],
        ],
      },
    );
    return;
  }

  const changed = await markPendingClaimVerified(
    deps.db,
    { telegramUserId: user.id, channelUsername: channel, code },
    now.toISOString(),
  );
  if (changed === 0) {
    await clearValidationSession(deps.db, user.id);
    await sendHtml(deps, chatId, "⚠️ تعذّر تحديث سجل التوثيق. أعد المحاولة من /start claim_@channel.");
    return;
  }

  await clearValidationSession(deps.db, user.id);
  await recordEventSafe(
    deps,
    {
      eventName: "claim_verified",
      source: session.source,
      telegramUserId: user.id,
      metadata: { channel_username: channel },
    },
    now,
  );

  const monetizeLink = botStartLink(deps, `monetize_${channel}`);
  const buttons: InlineKeyboardButton[][] = [];
  if (monetizeLink) {
    buttons.push([{ text: "💰 أكمل تسجيل قناتك للاشتراكات", url: monetizeLink }]);
  }
  buttons.push([
    { text: "🌐 صفحة أصحاب القنوات", url: `${siteBase(deps)}/monetize/` },
    { text: "📊 ترتيب القنوات", url: `${siteBase(deps)}/` },
  ]);

  await sendHtml(
    deps,
    chatId,
    `✅ <b>تم توثيق ملكية @${escapeHtml(channel)}</b>\n\n` +
      `يمكنك حذف منشور الكود الآن.\n` +
      `تم ربط التوثيق بطلبك في تجربة الـ10 أيام — هذه تجربة ولا يوجد دفع الآن.`,
    { inline_keyboard: buttons },
  );
}

// ---------------------------------------------------------------------------
// Text continuation for active sessions
// ---------------------------------------------------------------------------

export async function continueValidationText(
  text: string,
  message: TelegramMessage,
  deps: BotDeps,
  now: Date,
): Promise<boolean> {
  const user = message.from;
  if (!user) return false;
  const session = await getValidationSession(deps.db, user.id);
  if (!session) return false;

  const chatId = message.chat.id;

  if (session.flow === "ads") {
    if (session.step === "awaiting_project") {
      const project = cleanAnswer(text, 300);
      if (!project) {
        await sendHtml(deps, chatId, "✍️ أرسل وصفًا قصيرًا لمشروعك أو منتجك.");
        return true;
      }
      const updated: ValidationSession = {
        ...session,
        step: session.channelUsername ? "awaiting_budget" : "awaiting_channel",
        answers: { ...session.answers, project },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      if (session.channelUsername) {
        await sendAdvertiserBudgetQuestion(
          deps,
          chatId,
          String(updated.answers.package_label ?? `@${session.channelUsername}`),
        );
      } else {
        await sendAdvertiserChannelQuestion(deps, chatId);
      }
      return true;
    }

    if (session.step === "awaiting_channel") {
      const wantsBundle = /باقة|bundle|كل القنوات/i.test(text);
      const normalizedResult = normalizeChannelUsername(text);
      const normalized = normalizedResult ? normalizedResult.toLowerCase() : null;
      if (!wantsBundle && !normalized) {
        await sendHtml(
          deps,
          chatId,
          "لم أتعرف على قناة صالحة. اختر من الأزرار أعلاه أو أرسل <code>@channel</code>.",
        );
        return true;
      }
      const packageLabel = wantsBundle ? "باقة أفضل 6 قنوات" : `@${normalized}`;
      const updated: ValidationSession = {
        ...session,
        step: "awaiting_budget",
        channelUsername: wantsBundle ? null : normalized,
        answers: {
          ...session.answers,
          package_label: packageLabel,
          channel_username: wantsBundle ? null : normalized,
        },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      await sendAdvertiserBudgetQuestion(deps, chatId, packageLabel);
      return true;
    }

    await sendHtml(deps, chatId, "استخدم الأزرار الظاهرة أعلاه، أو أرسل /start للبدء من جديد.");
    return true;
  }

  if (session.flow === "monetize") {
    if (session.step === "awaiting_channel") {
      const normalizedResult = normalizeChannelUsername(text);
      const normalized = normalizedResult ? normalizedResult.toLowerCase() : null;
      if (!normalized) {
        await sendHtml(
          deps,
          chatId,
          "لم أتعرف على معرف قناة صالح. أرسل <code>@channel</code> أو رابط <code>t.me/channel</code>.",
        );
        return true;
      }
      let subscribers: number | null = null;
      try {
        subscribers = await getTrackedChannelSubscribers(deps.db, normalized);
      } catch (error) {
        console.error("Failed to load subscriber count for owner flow:", errorMessage(error));
      }
      const updated: ValidationSession = {
        ...session,
        step: "awaiting_paid",
        channelUsername: normalized,
        answers: { ...session.answers, channel_username: normalized, subscribers },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      await sendOwnerPaidQuestion(deps, chatId, normalized, subscribers);
      return true;
    }

    await sendHtml(deps, chatId, "استخدم الأزرار الظاهرة أعلاه، أو أرسل /start للبدء من جديد.");
    return true;
  }

  await sendHtml(
    deps,
    chatId,
    "اضغط زر «تحققت — تحقق الآن» بعد نشر الكود، أو أرسل /cancel للإلغاء.",
  );
  return true;
}

// ---------------------------------------------------------------------------
// Callback routing (`v:*`)
// ---------------------------------------------------------------------------

export async function handleValidationCallback(
  callback: TelegramCallbackQuery,
  deps: BotDeps,
  now: Date,
): Promise<void> {
  const chatId = callback.message?.chat.id ?? callback.from.id;
  const user = callback.from;
  const data = callback.data ?? "";
  let answered = false;

  const ack = async (text?: string, showAlert = false): Promise<void> => {
    if (answered) return;
    answered = true;
    await deps.telegram
      .answerCallbackQuery({
        callback_query_id: callback.id,
        ...(text ? { text } : {}),
        ...(showAlert ? { show_alert: true } : {}),
      })
      .catch(() => undefined);
  };

  const expired = async (): Promise<void> => {
    await ack("انتهت الجلسة");
    await sendHtml(deps, chatId, "⏳ انتهت صلاحية هذه الخطوة أو تم استخدامها مسبقًا.\nأرسل /start للبدء من جديد.");
  };

  try {
    if (data === "v:ads") {
      await ack("جارٍ بدء طلب الإعلان");
      await startAdvertiserFlow(user, chatId, deps, now, null, "bot:ads_button");
      return;
    }

    if (data === "v:monetize") {
      await ack("جارٍ بدء تحقيق الدخل");
      await startMonetizeFlow(user, chatId, deps, now, null, "bot:monetize_button");
      return;
    }

    if (data === "v:cancel") {
      await clearValidationSession(deps.db, user.id);
      await ack("تم الإلغاء");
      await sendHtml(deps, chatId, "تم إلغاء العملية. أرسل /start للبدء من جديد.");
      return;
    }

    if (data === "v:restart:ads") {
      await ack("إعادة البدء");
      await startAdvertiserFlow(user, chatId, deps, now, null, "bot:ads_restart");
      return;
    }

    if (data === "v:restart:monetize") {
      await ack("إعادة البدء");
      await startMonetizeFlow(user, chatId, deps, now, null, "bot:monetize_restart");
      return;
    }

    if (data.startsWith("v:cs:")) {
      const channel = data.slice("v:cs:".length);
      await ack("جارٍ تجهيز كود التوثيق");
      await startClaimFlow(user, chatId, deps, now, channel, "bot:claim_followup");
      return;
    }

    const session = await getValidationSession(deps.db, user.id);
    if (!session) {
      await expired();
      return;
    }

    if (data.startsWith("v:ads:ch:")) {
      if (session.flow !== "ads" || session.step !== "awaiting_channel") {
        await expired();
        return;
      }
      const choice = data.slice("v:ads:ch:".length);
      const wantsBundle = choice === "bundle";
      const normalizedChoice = wantsBundle ? null : normalizeChannelUsername(choice);
      const channel = normalizedChoice ? normalizedChoice.toLowerCase() : null;
      if (!wantsBundle && !channel) {
        await ack("اختيار غير صالح");
        return;
      }
      const packageLabel = wantsBundle ? "باقة أفضل 6 قنوات" : `@${channel}`;
      const updated: ValidationSession = {
        ...session,
        step: "awaiting_budget",
        channelUsername: channel,
        answers: {
          ...session.answers,
          package_label: packageLabel,
          channel_username: channel,
        },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      await ack("تم الاختيار");
      await sendAdvertiserBudgetQuestion(deps, chatId, packageLabel);
      return;
    }

    if (data.startsWith("v:ads:b:")) {
      if (session.flow !== "ads" || session.step !== "awaiting_budget") {
        await expired();
        return;
      }
      const budgetId = data.slice("v:ads:b:".length);
      const budget = ADVERTISER_BUDGETS.find((tier) => tier.id === budgetId);
      if (!budget) {
        await expired();
        return;
      }
      const updated: ValidationSession = {
        ...session,
        step: "awaiting_confirm",
        answers: {
          ...session.answers,
          budget_id: budget.id,
          budget_label: budget.label,
        },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      await ack("تم تسجيل الميزانية");
      await sendAdvertiserConfirm(deps, chatId, updated);
      return;
    }

    if (data === "v:ads:ok") {
      if (session.flow !== "ads" || session.step !== "awaiting_confirm") {
        await expired();
        return;
      }
      await ack("تم تأكيد الطلب ✅");
      await completeAdvertiserLead(user, chatId, deps, now, session);
      return;
    }

    if (data.startsWith("v:mon:paid:")) {
      if (session.flow !== "monetize" || session.step !== "awaiting_paid" || !session.channelUsername) {
        await expired();
        return;
      }
      const paidId = data.slice("v:mon:paid:".length);
      const option = OWNER_PAID_OPTIONS.find((item) => item.id === paidId);
      if (!option) {
        await expired();
        return;
      }
      const updated: ValidationSession = {
        ...session,
        step: "awaiting_price",
        answers: {
          ...session.answers,
          paid_id: option.id,
          paid_label: option.label,
          currently_paid: option.currentlyPaid,
          interested: option.interested,
        },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      await ack("تم التسجيل");
      await sendOwnerPriceQuestion(deps, chatId, session.channelUsername);
      return;
    }

    if (data.startsWith("v:mon:price:")) {
      if (session.flow !== "monetize" || session.step !== "awaiting_price") {
        await expired();
        return;
      }
      const priceId = data.slice("v:mon:price:".length);
      const tier = OWNER_PRICE_TIERS.find((item) => item.id === priceId);
      if (!tier) {
        await expired();
        return;
      }
      const updated: ValidationSession = {
        ...session,
        step: "awaiting_confirm",
        answers: {
          ...session.answers,
          price_id: tier.id,
          price_label: tier.label,
        },
      };
      await saveValidationSession(deps.db, updated, now.toISOString());
      await ack("تم تسجيل السعر");
      await sendOwnerConfirm(deps, chatId, updated);
      return;
    }

    if (data === "v:mon:ok") {
      if (session.flow !== "monetize" || session.step !== "awaiting_confirm") {
        await expired();
        return;
      }
      await ack("تم تأكيد الاهتمام ✅");
      await completeOwnerLead(user, chatId, deps, now, session);
      return;
    }

    if (data === "v:claim:check") {
      if (session.flow !== "claim" || session.step !== "awaiting_check") {
        await expired();
        return;
      }
      await checkClaim(user, chatId, deps, now, session, ack);
      return;
    }

    await ack("زر غير معروف");
  } catch (error) {
    console.error("Validation callback failed:", errorMessage(error));
    await ack("تعذّر تنفيذ الطلب مؤقتًا", true);
    await sendHtml(deps, chatId, "⚠️ حدث خطأ مؤقت. أرسل /start للبدء من جديد.").catch(() => undefined);
  }
}

export { RANKING_URL as VALIDATION_RANKING_URL };
