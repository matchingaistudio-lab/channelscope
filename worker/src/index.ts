import { processTelegramUpdate } from "./bot.ts";
import type { Env } from "./env.ts";
import { escapeHtml } from "./html.ts";
import { INDEXNOW_KEY_FILE } from "../../shared/indexnow.ts";
import { renderMediaKitPage } from "./kit.ts";
import { normalizeChannelUsername } from "../../scraper/parse.ts";
import { getLatestChannelSnapshot, isChannelPro } from "./repository.ts";
import { runDepositMonitor, type MonitorSummary } from "./monitor.ts";
import { isChannelVerified, isPageEventName, recordValidationEvent } from "./validation.ts";
import { createTelegramSender, type TelegramSender, type TelegramUpdate } from "./telegram.ts";

export interface RuntimeOverrides {
  telegram?: TelegramSender;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  baseUrl?: string;
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
    },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function simpleKitPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(title)} | ChannelScope</title>
<style>body{margin:0;font-family:"Segoe UI",Tahoma,Arial,sans-serif;background:#f5f7fb;color:#162033;display:grid;place-items:center;min-height:100vh;padding:20px}.card{max-width:560px;background:#fff;border:1px solid #e3e8f2;border-radius:18px;padding:26px;box-shadow:0 8px 24px rgba(16,30,54,.06);text-align:center}h1{font-size:20px;margin:0 0 10px;color:#0b1220}p{color:#5b6780;margin:0;line-height:1.7}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left[index] ^ right[index];
  }
  return diff === 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_SITE_MIRROR_ORIGIN = "https://channelscope.pages.dev";

function isSiteMirrorPath(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/index.html" ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml" ||
    pathname === "/ads" ||
    pathname === "/ads/" ||
    pathname === "/monetize" ||
    pathname === "/monetize/" ||
    pathname === `/${INDEXNOW_KEY_FILE}` ||
    pathname === "/c" ||
    pathname === "/c/" ||
    pathname.startsWith("/c/") ||
    pathname.startsWith("/assets/") ||
    pathname === "/favicon.ico"
  );
}

const MAX_PAGE_EVENT_BODY = 2048;

async function handlePageEvent(request: Request, env: Env): Promise<Response> {
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return json({ ok: false, error: "invalid_body" }, 400);
  }
  if (raw.length === 0 || raw.length > MAX_PAGE_EVENT_BODY) {
    return json({ ok: false, error: "invalid_body" }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json({ ok: false, error: "invalid_event" }, 400);
  }
  const record = parsed as Record<string, unknown>;
  const eventName = typeof record.event === "string" ? record.event : "";
  if (!isPageEventName(eventName)) {
    return json({ ok: false, error: "invalid_event" }, 400);
  }
  const page = typeof record.page === "string" ? record.page : null;
  const source = typeof record.source === "string" ? record.source : null;

  try {
    await recordValidationEvent(env.DB, { eventName, page, source });
  } catch (error) {
    console.error("Page event insert failed:", errorMessage(error));
    return json({ ok: false, error: "temporary_error" }, 500);
  }
  return json({ ok: true }, 200);
}

async function handleSiteMirror(
  request: Request,
  env: Env,
  overrides?: RuntimeOverrides,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  const requestUrl = new URL(request.url);
  const upstreamOrigin = (env.SITE_MIRROR_ORIGIN?.trim() || DEFAULT_SITE_MIRROR_ORIGIN).replace(/\/+$/, "");
  const mirrorOrigin = requestUrl.origin;
  const target = `${upstreamOrigin}${requestUrl.pathname}${requestUrl.search}`;
  const fetchImpl = overrides?.fetchImpl ?? fetch;

  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method: "GET",
      headers: { accept: request.headers.get("accept") ?? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.error("Site mirror fetch failed:", errorMessage(error));
    return html(simpleKitPage("الموقع غير متاح مؤقتًا", "تعذّر تحميل الموقع الآن. حاول بعد قليل."), 502);
  }

  const headers = new Headers(upstream.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("content-security-policy");
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  headers.set("x-channelscope-mirror", "pages");

  const location = headers.get("location");
  if (location?.startsWith(upstreamOrigin)) {
    headers.set("location", `${mirrorOrigin}${location.slice(upstreamOrigin.length)}`);
  }

  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    // HTML pages change daily (and during the validation trial); never pin them for a week.
    headers.set("cache-control", "public, max-age=0, s-maxage=60, must-revalidate");
  }
  const isText =
    contentType.includes("text/") ||
    contentType.includes("application/xml") ||
    contentType.includes("application/xhtml+xml");
  if (!isText) {
    const body = await upstream.arrayBuffer();
    return new Response(body, { status: upstream.status, headers });
  }

  const raw = await upstream.text();
  const rewritten = upstreamOrigin === mirrorOrigin ? raw : raw.split(upstreamOrigin).join(mirrorOrigin);
  return new Response(rewritten, { status: upstream.status, headers });
}

function resolveBaseUrl(request: Request, env: Env, overrides?: RuntimeOverrides): string {
  const overrideBase = overrides?.baseUrl?.trim();
  if (overrideBase) return overrideBase.replace(/\/+$/, "");
  const configured = env.PUBLIC_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(request.url).origin;
}

async function handleWebhook(request: Request, env: Env, overrides?: RuntimeOverrides): Promise<Response> {
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
  if (!expectedSecret) {
    return json({ ok: false, error: "webhook_secret_not_configured" }, 503);
  }

  const providedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!providedSecret || !timingSafeEqualStrings(providedSecret, expectedSecret)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  let update: TelegramUpdate;
  try {
    const parsed: unknown = await request.json();
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ ok: false, error: "invalid_update" }, 400);
    }
    update = parsed as TelegramUpdate;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }

  let telegram = overrides?.telegram;
  if (!telegram) {
    try {
      telegram = createTelegramSender({
        token: env.TELEGRAM_BOT_TOKEN ?? "",
        apiBase: env.TELEGRAM_API_BASE,
        fetchImpl: overrides?.fetchImpl,
      });
    } catch (error) {
      console.error("Telegram sender is not configured:", errorMessage(error));
      return json({ ok: false, error: "telegram_not_configured" }, 503);
    }
  }

  try {
    await processTelegramUpdate(update, {
      db: env.DB,
      env,
      telegram,
      fetchImpl: overrides?.fetchImpl,
      now: overrides?.now,
      baseUrl: resolveBaseUrl(request, env, overrides),
    });
    return json({ ok: true }, 200);
  } catch (error) {
    console.error("Failed to process Telegram update:", errorMessage(error));
    return json({ ok: false, error: "update_processing_failed" }, 500);
  }
}

async function handleKit(
  request: Request,
  env: Env,
  usernameRaw: string,
  overrides?: RuntimeOverrides,
): Promise<Response> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(usernameRaw);
  } catch {
    return html(simpleKitPage("رابط غير صالح", "معرف القناة في الرابط غير صالح."), 400);
  }

  const normalized = normalizeChannelUsername(decoded);
  if (!normalized) {
    return html(simpleKitPage("القناة غير موجودة", "تأكد من معرف القناة العامة في الرابط."), 404);
  }

  let data;
  try {
    data = await getLatestChannelSnapshot(env.DB, normalized);
  } catch (error) {
    console.error("D1 read failed in Media Kit:", errorMessage(error));
    return html(simpleKitPage("خطأ مؤقت", "تعذّر تجهيز الصفحة الآن. حاول بعد قليل."), 500);
  }

  if (!data) {
    return html(simpleKitPage("القناة غير موجودة", "لم نجد بيانات محفوظة لهذه القناة بعد. أرسل معرفها إلى بوت ChannelScope لتجهيز بطاقتها."), 404);
  }

  if (data.channel.optedOutAt) {
    return html(simpleKitPage("الصفحة غير متاحة", "أوقفت هذه القناة عرض صفحتها العامة على ChannelScope."), 410);
  }

  const nowIso = (overrides?.now ?? (() => new Date()))().toISOString();
  let pro = false;
  try {
    pro = await isChannelPro(env.DB, data.channel.id, nowIso);
  } catch (error) {
    console.error("D1 Pro lookup failed in Media Kit:", errorMessage(error));
    pro = false; // Fail-Closed: if entitlement cannot be verified, keep the free watermark.
  }

  let verified = false;
  try {
    verified = await isChannelVerified(env.DB, data.channel.username);
  } catch (error) {
    console.error("D1 verified lookup failed in Media Kit:", errorMessage(error));
    verified = false; // Fail-Closed: badge only appears when a verified claim is confirmed.
  }

  const response = html(
    renderMediaKitPage(data, {
      watermark: !pro,
      botUrl: env.TELEGRAM_BOT_URL?.trim() || "https://t.me/ChannelScopeeBot",
      pageUrl: `${resolveBaseUrl(request, env, overrides)}/kit/${data.channel.username}`,
      verified,
    }),
    200,
  );
  response.headers.set("X-ChannelScope-Watermark", pro ? "pro" : "free");
  return response;
}

export async function handleRequest(request: Request, env: Env, overrides?: RuntimeOverrides): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === "/health" && request.method === "GET") {
    try {
      const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
      if (!row || Number(row.ok) !== 1) throw new Error("unexpected database response");
      return json({ ok: true, service: "channelscope", database: "ok" });
    } catch (error) {
      console.error("Health check database error:", errorMessage(error));
      return json({ ok: false, service: "channelscope", database: "error" }, 500);
    }
  }

  if (pathname === "/telegram/webhook") {
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    return handleWebhook(request, env, overrides);
  }

  if (pathname === "/api/event") {
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    return handlePageEvent(request, env);
  }

  const kitMatch = pathname.match(/^\/kit\/([^/]+)\/?$/);
  if (kitMatch) {
    if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
    return handleKit(request, env, kitMatch[1], overrides);
  }

  if (isSiteMirrorPath(pathname)) {
    return handleSiteMirror(request, env, overrides);
  }

  return json({ ok: false, error: "not_found" }, 404);
}

export interface ScheduledOverrides extends RuntimeOverrides {
  /** Inject an already-created Telegram sender (tests/cron); otherwise it is built from env. */
  telegram?: TelegramSender;
}

/**
 * Cron entry point: scans BEP20 USDT deposits, updates ledger + Pro, sends reminders/renewals.
 * Also exported so local tests and the scheduled dev route can execute the exact same logic.
 */
export async function handleScheduled(
  env: Env,
  overrides: ScheduledOverrides = {},
): Promise<MonitorSummary> {
  let telegram = overrides.telegram;
  if (!telegram && env.TELEGRAM_BOT_TOKEN?.trim()) {
    try {
      telegram = createTelegramSender({
        token: env.TELEGRAM_BOT_TOKEN,
        apiBase: env.TELEGRAM_API_BASE,
        fetchImpl: overrides.fetchImpl,
      });
    } catch (error) {
      console.error("Telegram sender unavailable for monitor notifications:", errorMessage(error));
    }
  }

  const summary = await runDepositMonitor({
    db: env.DB,
    env,
    telegram,
    fetchImpl: overrides.fetchImpl,
    now: overrides.now,
  });
  console.log(
    "Deposit monitor summary:",
    JSON.stringify({
      ...summary,
      telegramConfigured: telegram !== undefined,
    }),
  );
  return summary;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    try {
      await handleScheduled(env);
    } catch (error) {
      console.error("Scheduled deposit monitor failed:", errorMessage(error));
      throw error;
    }
  },
};
