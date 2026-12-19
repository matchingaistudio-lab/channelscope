import assert from "node:assert/strict";
import test from "node:test";
import { processTelegramUpdate, type BotDeps } from "../worker/src/bot.ts";
import type { Env } from "../worker/src/env.ts";
import { handleRequest } from "../worker/src/index.ts";
import { saveChannelSnapshot } from "../worker/src/repository.ts";
import {
  createTelegramSender,
  type AnswerCallbackQueryPayload,
  type AnswerInlineQueryPayload,
  type SendMessagePayload,
  type TelegramSender,
  type TelegramUpdate,
} from "../worker/src/telegram.ts";
import { createTestDatabase, readTestXpub, type SqliteD1Database } from "./helpers/sqlite-d1.ts";

const FIXED_NOW = new Date("2026-12-15T14:00:00.000Z");
const BASE_URL = "https://kit.example.test";
const TEST_SECRET = "test-webhook-secret";

class FakeTelegram implements TelegramSender {
  messages: SendMessagePayload[] = [];
  answers: AnswerCallbackQueryPayload[] = [];
  inlineAnswers: AnswerInlineQueryPayload[] = [];

  async sendMessage(payload: SendMessagePayload): Promise<void> {
    this.messages.push(payload);
  }

  async answerCallbackQuery(payload: AnswerCallbackQueryPayload): Promise<void> {
    this.answers.push(payload);
  }

  async answerInlineQuery(payload: AnswerInlineQueryPayload): Promise<void> {
    this.inlineAnswers.push(payload);
  }
}

function createEnv(db: SqliteD1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    BEP20_XPUB: readTestXpub(),
    TELEGRAM_BOT_TOKEN: "TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: TEST_SECRET,
    PUBLIC_BASE_URL: BASE_URL,
    SNAPSHOT_MAX_AGE_HOURS: "24",
    ...overrides,
  };
}

function createDeps(
  db: SqliteD1Database,
  telegram: FakeTelegram,
  fetchImpl: typeof fetch,
  envOverrides: Partial<Env> = {},
): BotDeps {
  return {
    db,
    env: createEnv(db, envOverrides),
    telegram,
    fetchImpl,
    now: () => FIXED_NOW,
    baseUrl: BASE_URL,
  };
}

function messageUpdate(
  userId: number,
  text: string,
  updateId = 1,
  chatId = userId,
): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: userId, is_bot: false, first_name: "Tester", username: `tester${userId}`, language_code: "ar" },
      chat: { id: chatId, type: "private" },
      text,
    },
  };
}

function callbackUpdate(userId: number, data = "pro:upgrade", updateId = 10): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      from: { id: userId, is_bot: false, first_name: "Tester", username: `tester${userId}` },
      data,
      message: {
        message_id: updateId,
        chat: { id: userId, type: "private" },
      },
    },
  };
}

function channelInfo(title = "قناة الاختبار", subscribers = "12.4K"): string {
  return `
    <div class="tgme_channel_info">
      <div class="tgme_channel_info_header">
        <div class="tgme_channel_info_header_title"><span dir="auto">${title}</span></div>
      </div>
      <div class="tgme_channel_info_counters">
        <div class="tgme_channel_info_counter">
          <span class="counter_value">${subscribers}</span>
          <span class="counter_type">subscribers</span>
        </div>
      </div>
    </div>`;
}

function messageHtml(options: { post: string; views?: string | null; text?: string; datetime?: string }): string {
  const views =
    options.views === undefined
      ? `<span class="tgme_widget_message_views">1.2K</span>`
      : options.views === null
        ? ""
        : `<span class="tgme_widget_message_views">${options.views}</span>`;
  const text = options.text ?? "ارتفاع البيتكوين اليوم";
  const datetime = options.datetime ?? "2026-12-15T10:00:00+00:00";
  return `
    <div class="tgme_widget_message_wrap">
      <div class="tgme_widget_message" data-post="${options.post}">
        <div class="tgme_widget_message_text">${text}</div>
        <div class="tgme_widget_message_footer">
          ${views}
          <a class="tgme_widget_message_date"><time datetime="${datetime}">10:00</time></a>
        </div>
      </div>
    </div>`;
}

function channelPage(options: { title?: string; subscribers?: string; messages?: string } = {}): string {
  const messages =
    options.messages ??
    [
      messageHtml({ post: "testchan/101", views: "1.2K", text: "ارتفاع البيتكوين اليوم" }),
      messageHtml({ post: "testchan/102", views: "884", text: "Bitcoin volume update" }),
    ].join("");
  return `<!doctype html><html><body><main>
    ${channelInfo(options.title, options.subscribers)}
    <section class="tgme_channel_history">${messages}</section>
  </main></body></html>`;
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

test("POST /start returns the Arabic welcome and records the user", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      throw new Error("fetch must not be called for /start");
    }) as typeof fetch;

    await processTelegramUpdate(messageUpdate(900001, "/start"), createDeps(db, telegram, fetchImpl));

    assert.equal(fetchCalls, 0);
    assert.equal(telegram.messages.length, 1);
    const payload = telegram.messages[0];
    assert.equal(payload.chat_id, 900001);
    assert.equal(payload.parse_mode, "HTML");
    assert.match(payload.text, /ChannelScope/);
    assert.match(payload.text, /@channel/);
    assert.match(payload.text, /Media Kit/);
    assert.match(payload.text, /ChannelScope Ranking/);
    assert.deepEqual(payload.reply_markup?.inline_keyboard, [
      [
        { text: "📣 أعلن في قنوات الكريبتو", callback_data: "v:ads" },
        { text: "💰 اربح من قناتك", callback_data: "v:monetize" },
      ],
      [
        { text: "🌐 موقع ChannelScope", url: "https://kit.example.test/" },
        { text: "📊 قناة الترتيب اليومي", url: "https://t.me/ChannelScopeRanking" },
      ],
    ]);

    const user = await db
      .prepare("SELECT telegram_user_id, username FROM users WHERE telegram_user_id = ?")
      .bind(900001)
      .first<{ telegram_user_id: number; username: string }>();
    assert.equal(user?.telegram_user_id, 900001);
    assert.equal(user?.username, "tester900001");
  } finally {
    db.close();
  }
});

test("sending a channel handle fetches t.me once, stores snapshot/posts in D1, and shows card + Media Kit + Pro button", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === "https://t.me/s/testchan") return htmlResponse(channelPage());
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await processTelegramUpdate(messageUpdate(900002, "@TestChan"), createDeps(db, telegram, fetchImpl));

    assert.deepEqual(fetchedUrls, ["https://t.me/s/testchan"]);
    assert.equal(telegram.messages.length, 1);

    const card = telegram.messages[0];
    assert.equal(card.chat_id, 900002);
    assert.equal(card.parse_mode, "HTML");
    assert.match(card.text, /قناة الاختبار/);
    assert.match(card.text, /@testchan/);
    assert.match(card.text, /12\.4K \(12,400\)/);
    assert.match(card.text, /متوسط المشاهدات: 1,042/);
    assert.match(card.text, /المنشورات المحللة: 2/);
    assert.match(card.text, /https:\/\/kit\.example\.test\/kit\/testchan/);
    assert.match(card.text, /Media Kit/);
    assert.match(card.text, /بعلامة مائية/);

    const keyboard = card.reply_markup?.inline_keyboard;
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent("https://kit.example.test/kit/testchan")}&text=${encodeURIComponent("Media Kit قناة قناة الاختبار على ChannelScope")}`;
    assert.deepEqual(keyboard, [
      [{ text: "ترقية إلى Pro (10 USDT)", callback_data: "pro:upgrade" }],
      [
        { text: "🔗 فتح Media Kit", url: "https://kit.example.test/kit/testchan" },
        { text: "📊 قناة الترتيب اليومي", url: "https://t.me/ChannelScopeRanking" },
      ],
      [{ text: "📤 شارك Media Kit", url: shareUrl }],
    ]);

    const channel = await db
      .prepare("SELECT id, username, title FROM channels WHERE username = 'testchan'")
      .first<{ id: number; username: string; title: string }>();
    assert.equal(channel?.title, "قناة الاختبار");

    const snapshot = await db
      .prepare(
        "SELECT title, subscribers, subscribers_raw, posts_count, views_covered, source FROM snapshots WHERE channel_id = ?",
      )
      .bind(channel?.id)
      .first<{
        title: string;
        subscribers: number;
        subscribers_raw: string;
        posts_count: number;
        views_covered: number;
        source: string;
      }>();
    assert.deepEqual(snapshot, {
      title: "قناة الاختبار",
      subscribers: 12400,
      subscribers_raw: "12.4K",
      posts_count: 2,
      views_covered: 2,
      source: "t.me/s",
    });

    const posts = await db
      .prepare("SELECT post_id, views, has_arabic FROM posts ORDER BY post_id")
      .all<{ post_id: string; views: number; has_arabic: number }>();
    assert.deepEqual(posts.results, [
      { post_id: "testchan/101", views: 1200, has_arabic: 1 },
      { post_id: "testchan/102", views: 884, has_arabic: 0 },
    ]);

    // A second user asking for the same channel within the freshness window reads D1, no new fetch.
    await processTelegramUpdate(messageUpdate(900003, "testchan", 2), createDeps(db, telegram, fetchImpl));
    assert.deepEqual(fetchedUrls, ["https://t.me/s/testchan"]);
    assert.equal(telegram.messages.length, 2);
    assert.match(telegram.messages[1].text, /قناة الاختبار/);
    assert.match(telegram.messages[1].text, /https:\/\/kit\.example\.test\/kit\/testchan/);

    const counts = await db
      .prepare("SELECT (SELECT COUNT(*) FROM channels) AS channels, (SELECT COUNT(*) FROM snapshots) AS snapshots")
      .first<{ channels: number; snapshots: number }>();
    assert.deepEqual(counts, { channels: 1, snapshots: 1 });
  } finally {
    db.close();
  }
});

test("Telegram deep link /start ch_<channel> opens the channel card directly", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === "https://t.me/s/testchan") return htmlResponse(channelPage());
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await processTelegramUpdate(messageUpdate(900010, "/start ch_TestChan"), createDeps(db, telegram, fetchImpl));

    assert.deepEqual(fetchedUrls, ["https://t.me/s/testchan"]);
    assert.equal(telegram.messages.length, 1, "deep link must send only the channel card, not the welcome");
    const card = telegram.messages[0];
    assert.match(card.text, /قناة الاختبار/);
    assert.match(card.text, /https:\/\/kit\.example\.test\/kit\/testchan/);
    assert.equal(card.reply_markup?.inline_keyboard[0][0].callback_data, "pro:upgrade");

    // A malformed payload falls back to the normal welcome without fetching anything.
    const before = fetchedUrls.length;
    await processTelegramUpdate(messageUpdate(900011, "/start ch_"), createDeps(db, telegram, fetchImpl));
    assert.equal(fetchedUrls.length, before);
    assert.match(telegram.messages[1].text, /ChannelScope/);
  } finally {
    db.close();
  }
});

test("Pro callback derives and stores a permanent unique BEP20 address per user with the exact warning", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchImpl = (async () => {
      throw new Error("no network expected");
    }) as typeof fetch;

    await processTelegramUpdate(callbackUpdate(5001, "pro:upgrade", 20), createDeps(db, telegram, fetchImpl));

    assert.equal(telegram.answers.length, 1);
    assert.equal(telegram.messages.length, 1);
    const firstMessage = telegram.messages[0];
    const firstAddress = "0x4706cC43154d3E8316EB910d010113ea45FE03A1";
    assert.match(firstMessage.text, new RegExp(firstAddress));
    assert.ok(firstMessage.text.includes("BEP20 فقط — أرسل 11 USDT لتغطية رسوم السحب"));
    assert.match(firstMessage.text, /10 USDT/);
    assert.match(firstMessage.text, /11 USDT/);
    assert.match(firstMessage.text, /m\/44'\/60'\/0'\/0\/0/);

    const row1 = await db
      .prepare(
        `SELECT u.telegram_user_id, d.chain_id, d.address, d.derivation_index, d.derivation_path
         FROM deposit_addresses d JOIN users u ON u.id = d.user_id WHERE u.telegram_user_id = ?`,
      )
      .bind(5001)
      .first<{
        telegram_user_id: number;
        chain_id: number;
        address: string;
        derivation_index: number;
        derivation_path: string;
      }>();
    assert.deepEqual(row1, {
      telegram_user_id: 5001,
      chain_id: 56,
      address: firstAddress,
      derivation_index: 0,
      derivation_path: "m/44'/60'/0'/0/0",
    });

    // Clicking again returns the same permanent address and never allocates a second row.
    await processTelegramUpdate(callbackUpdate(5001, "pro:upgrade", 21), createDeps(db, telegram, fetchImpl));
    assert.equal(telegram.messages.length, 2);
    assert.equal(telegram.messages[1].text, firstMessage.text);
    assert.equal(telegram.answers[1].text, "عنوان الإيداع الدائم جاهز");

    // A different user gets the next unique index/address.
    await processTelegramUpdate(callbackUpdate(5002, "pro:upgrade", 22), createDeps(db, telegram, fetchImpl));
    const secondAddress = "0x2e73989BfEF41d266F218D0032a10b8bA7d3a42B";
    assert.match(telegram.messages[2].text, new RegExp(secondAddress));
    assert.notEqual(telegram.messages[2].text, firstMessage.text);

    const rows = await db
      .prepare(
        `SELECT u.telegram_user_id, d.address, d.derivation_index, d.derivation_path
         FROM deposit_addresses d JOIN users u ON u.id = d.user_id ORDER BY d.derivation_index`,
      )
      .all<{ telegram_user_id: number; address: string; derivation_index: number; derivation_path: string }>();
    assert.deepEqual(rows.results, [
      {
        telegram_user_id: 5001,
        address: firstAddress,
        derivation_index: 0,
        derivation_path: "m/44'/60'/0'/0/0",
      },
      {
        telegram_user_id: 5002,
        address: secondAddress,
        derivation_index: 1,
        derivation_path: "m/44'/60'/0'/0/1",
      },
    ]);
  } finally {
    db.close();
  }
});

test("Fail-Closed: hides the Pro upgrade button when BEP20_XPUB is not configured", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === "https://t.me/s/testchan") return htmlResponse(channelPage());
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await processTelegramUpdate(
      messageUpdate(910001, "@testchan"),
      createDeps(db, telegram, fetchImpl, { BEP20_XPUB: undefined }),
    );

    assert.equal(telegram.messages.length, 1);
    assert.match(telegram.messages[0].text, /Media Kit/);
    assert.equal(telegram.messages[0].reply_markup, undefined);
  } finally {
    db.close();
  }
});

test("Pro callback refuses xprv/private-key material before creating any deposit address", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchImpl = (async () => {
      throw new Error("no network expected");
    }) as typeof fetch;
    const deps = createDeps(db, telegram, fetchImpl, { BEP20_XPUB: "xprvFAKE_PRIVATE_KEY_MATERIAL" });

    await processTelegramUpdate(callbackUpdate(6001, "pro:upgrade", 30), deps);

    assert.equal(telegram.messages.length, 1);
    assert.match(telegram.messages[0].text, /تعذر تجهيز عنوان الإيداع/);
    assert.equal(telegram.answers[0].show_alert, true);

    const count = await db
      .prepare("SELECT COUNT(*) AS count FROM deposit_addresses")
      .first<{ count: number }>();
    assert.equal(Number(count?.count), 0);
  } finally {
    db.close();
  }
});

test("Fail-Closed: shape_changed live page shows no metrics and saves nothing", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchImpl = (async () =>
      htmlResponse("<html><body><article data-new-post='changed/1'>new markup</article></body></html>")) as typeof fetch;

    await processTelegramUpdate(messageUpdate(7001, "@changedchan"), createDeps(db, telegram, fetchImpl));

    assert.equal(telegram.messages.length, 1);
    assert.match(telegram.messages[0].text, /Fail-Closed/);
    assert.doesNotMatch(telegram.messages[0].text, /المشتركون:/);
    assert.equal(telegram.messages[0].reply_markup, undefined);

    const counts = await db
      .prepare("SELECT (SELECT COUNT(*) FROM channels) AS channels, (SELECT COUNT(*) FROM snapshots) AS snapshots")
      .first<{ channels: number; snapshots: number }>();
    assert.deepEqual(counts, { channels: 0, snapshots: 0 });
  } finally {
    db.close();
  }
});

test("non-public channel returns a clear Arabic message and invalid input is rejected without fetching", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      fetchedUrls.push(url);
      return htmlResponse(
        `<html><body><div class="tgme_page"><div class="tgme_page_title">Private</div></div></body></html>`,
      );
    }) as typeof fetch;

    await processTelegramUpdate(messageUpdate(8001, "@privatechan"), createDeps(db, telegram, fetchImpl));
    assert.deepEqual(fetchedUrls, ["https://t.me/s/privatechan"]);
    assert.match(telegram.messages[0].text, /لم أجد قناة عامة/);

    await processTelegramUpdate(messageUpdate(8001, "hello world!!", 2), createDeps(db, telegram, fetchImpl));
    assert.match(telegram.messages[1].text, /لم أتعرف على معرف قناة صالح/);

    await processTelegramUpdate(messageUpdate(8001, "/help", 3), createDeps(db, telegram, fetchImpl));
    assert.match(telegram.messages[2].text, /\/start/);

    assert.deepEqual(fetchedUrls, ["https://t.me/s/privatechan"]);
  } finally {
    db.close();
  }
});

test("webhook secret header protects POST /telegram/webhook and /kit renders watermarked HTML with opt-out guard", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const env = createEnv(db, { PUBLIC_BASE_URL: "http://localhost:8787", TELEGRAM_BOT_URL: "https://t.me/CustomBot" });
    const fetchImpl = (async () => {
      throw new Error("no network expected");
    }) as typeof fetch;
    const overrides = { telegram, fetchImpl, now: () => FIXED_NOW };

    // Missing and wrong secret -> 401, Telegram never called.
    const noSecret = await handleRequest(
      new Request("http://localhost:8787/telegram/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(messageUpdate(1, "/start")),
      }),
      env,
      overrides,
    );
    assert.equal(noSecret.status, 401);

    const wrongSecret = await handleRequest(
      new Request("http://localhost:8787/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong",
        },
        body: JSON.stringify(messageUpdate(1, "/start")),
      }),
      env,
      overrides,
    );
    assert.equal(wrongSecret.status, 401);
    assert.equal(telegram.messages.length, 0);

    // Correct secret -> processed.
    const ok = await handleRequest(
      new Request("http://localhost:8787/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": TEST_SECRET,
        },
        body: JSON.stringify(messageUpdate(1, "/start")),
      }),
      env,
      overrides,
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.equal(telegram.messages.length, 1);

    // Seed a snapshot for the Media Kit page (with HTML-sensitive title to verify escaping).
    const title = `قناة <تجربة> & أخبار "الكريبتو"`;
    await saveChannelSnapshot(db, {
      username: "kitchan",
      title,
      subscribers: 12400,
      subscribersRaw: "12.4K",
      posts: [
        {
          postId: "kitchan/101",
          datetime: "2026-12-15T10:00:00+00:00",
          views: 1200,
          viewsRaw: "1.2K",
          textLength: 20,
          hasText: true,
          hasArabic: true,
        },
        {
          postId: "kitchan/102",
          datetime: "2026-12-14T09:00:00+00:00",
          views: 884,
          viewsRaw: "884",
          textLength: 21,
          hasText: true,
          hasArabic: false,
        },
      ],
      capturedAt: "2026-12-15T13:00:00.000Z",
      runId: "run-kit-1",
      source: "t.me/s",
      gateVerdict: "PASS",
    });

    const kit = await handleRequest(new Request("http://localhost:8787/kit/KitChan"), env, overrides);
    assert.equal(kit.status, 200);
    assert.equal(kit.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(kit.headers.get("x-channelscope-watermark"), "free");
    const html = await kit.text();
    assert.match(html, /نسخة مجانية/);
    assert.match(html, /علامة مائية/);
    assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.match(html, /watermark-layer/);
    assert.match(html, /قناة &lt;تجربة&gt; &amp; أخبار &quot;الكريبتو&quot;/);
    assert.ok(!html.includes("<تجربة>"));
    assert.match(html, /12\.4K \(12,400\)/);
    assert.match(html, /1,042/);
    assert.match(html, /2026-12-15/);
    assert.match(html, /📊|Media Kit/);
    assert.match(html, /هل لديك قناة كريبتو/);
    assert.ok(html.includes('href="https://t.me/CustomBot"'), "free kit must link to the bot growth CTA");
    assert.ok(
      html.includes(
        'href="https://t.me/share/url?url=http%3A%2F%2Flocalhost%3A8787%2Fkit%2Fkitchan&amp;text=',
      ),
      "free kit must expose a one-click Telegram share link",
    );

    // Automated opt-out guard: opted-out channel is no longer rendered publicly.
    await db
      .prepare("UPDATE channels SET opted_out_at = ? WHERE username = 'kitchan'")
      .bind(FIXED_NOW.toISOString())
      .run();
    const optedOut = await handleRequest(new Request("http://localhost:8787/kit/kitchan"), env, overrides);
    assert.equal(optedOut.status, 410);
    const optedOutHtml = await optedOut.text();
    assert.match(optedOutHtml, /أوقفت هذه القناة/);
    assert.ok(!optedOutHtml.includes("12,400"));

    const missing = await handleRequest(new Request("http://localhost:8787/kit/nochan"), env, overrides);
    assert.equal(missing.status, 404);

    const health = await handleRequest(new Request("http://localhost:8787/health"), env, overrides);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: "channelscope", database: "ok" });
  } finally {
    db.close();
  }
});

test("static site mirror proxies the pages origin and rewrites links to the Worker origin", async () => {
  const db = createTestDatabase();
  try {
    const env = createEnv(db, { SITE_MIRROR_ORIGIN: "https://site.example.test" });
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method });
      if (String(input) === "https://site.example.test/") {
        return new Response(
          '<!doctype html><html><body><a href="https://site.example.test/c/testchan/">القناة</a></body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const response = await handleRequest(
      new Request("https://mirror.example.workers.dev/"),
      env,
      { fetchImpl },
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-channelscope-mirror"), "pages");
    const body = await response.text();
    assert.match(body, /https:\/\/mirror\.example\.workers\.dev\/c\/testchan\//);
    assert.ok(!body.includes("site.example.test"));
    assert.deepEqual(requests, [{ url: "https://site.example.test/", method: "GET" }]);
  } finally {
    db.close();
  }
});

test("static site mirror proxies stylesheet assets so the page is styled", async () => {
  const db = createTestDatabase();
  try {
    const env = createEnv(db, { SITE_MIRROR_ORIGIN: "https://site.example.test" });
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      requests.push(String(input));
      if (String(input) === "https://site.example.test/assets/style.css") {
        return new Response("body{background:#0b1220;color:#fff}", {
          status: 200,
          headers: { "content-type": "text/css; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const response = await handleRequest(
      new Request("https://mirror.example.workers.dev/assets/style.css"),
      env,
      { fetchImpl },
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-channelscope-mirror"), "pages");
    assert.match(response.headers.get("content-type") ?? "", /text\/css/);
    assert.equal(await response.text(), "body{background:#0b1220;color:#fff}");
    assert.deepEqual(requests, ["https://site.example.test/assets/style.css"]);
  } finally {
    db.close();
  }
});

test("validation ads flow: /start ads -> text questions -> qualified advertiser lead and events", async () => {
  const db = createTestDatabase();
  try {
    const telegram = new FakeTelegram();
    const fetchImpl = (async () => {
      throw new Error("no network expected for ads flow");
    }) as typeof fetch;
    const deps = createDeps(db, telegram, fetchImpl);

    await processTelegramUpdate(messageUpdate(920001, "/start ads", 100), deps);
    assert.match(telegram.messages[0].text, /ما اسم مشروعك أو منتجك/);
    assert.match(telegram.messages[0].text, /تجربة 10 أيام/);

    await processTelegramUpdate(messageUpdate(920001, "منصة تداول <آمنة> & سريعة", 101), deps);
    assert.match(telegram.messages[1].text, /اختر القناة أو الباقة/);
    assert.ok(telegram.messages[1].reply_markup?.inline_keyboard.some((row) => row.some((button) => button.callback_data === "v:ads:ch:bundle")));

    await processTelegramUpdate(callbackUpdate(920001, "v:ads:ch:alpha_crypto", 102), deps);
    assert.match(telegram.messages[2].text, /ما الميزانية التقريبية/);
    assert.match(telegram.messages[2].text, /@alpha_crypto/);

    await processTelegramUpdate(callbackUpdate(920001, "v:ads:b:100_300", 103), deps);
    assert.match(telegram.messages[3].text, /ملخص طلب الإعلان/);
    assert.match(telegram.messages[3].text, /منصة تداول &lt;آمنة&gt; &amp; سريعة/);
    assert.equal(telegram.messages[3].text.includes("<آمنة>"), false, "project text must be escaped in HTML messages");

    await processTelegramUpdate(callbackUpdate(920001, "v:ads:ok", 104), deps);
    assert.match(telegram.messages[4].text, /تم تسجيل طلبك/);
    assert.match(telegram.messages[4].text, /تجربة 10 أيام/);

    const lead = await db
      .prepare(
        `SELECT lead_type, status, telegram_user_id, telegram_username, channel_username, source, answers_json, summary
         FROM validation_leads WHERE lead_type = 'advertiser'`,
      )
      .first<{
        lead_type: string;
        status: string;
        telegram_user_id: number;
        telegram_username: string;
        channel_username: string;
        source: string;
        answers_json: string;
        summary: string;
      }>();
    assert.ok(lead);
    assert.equal(lead.lead_type, "advertiser");
    assert.equal(lead.status, "qualified");
    assert.equal(lead.telegram_user_id, 920001);
    assert.equal(lead.telegram_username, "tester920001");
    assert.equal(lead.channel_username, "alpha_crypto");
    assert.equal(lead.source, "start:ads");
    const answers = JSON.parse(lead.answers_json) as Record<string, unknown>;
    assert.deepEqual(answers, {
      project: "منصة تداول <آمنة> & سريعة",
      package_label: "@alpha_crypto",
      channel_username: "alpha_crypto",
      budget_id: "100_300",
      budget_label: "$100 – $300",
      qualified: true,
    });
    assert.match(lead.summary, /معلن/);

    const session = await db
      .prepare("SELECT COUNT(*) AS count FROM validation_sessions WHERE telegram_user_id = 920001")
      .first<{ count: number }>();
    assert.equal(Number(session?.count), 0, "completed flow must clear its session");

    const events = await db
      .prepare("SELECT event_name, source FROM validation_events WHERE telegram_user_id = 920001 ORDER BY id")
      .all<{ event_name: string; source: string }>();
    assert.deepEqual(
      events.results.map((event) => event.event_name),
      ["bot_start", "flow_started", "lead_completed"],
    );
    assert.equal(events.results[0].source, "start:ads");

    // A low budget is recorded but not qualified.
    await processTelegramUpdate(messageUpdate(920002, "/start ads_alpha_crypto", 110), deps);
    await processTelegramUpdate(messageUpdate(920002, "مشروع صغير", 111), deps);
    assert.match(telegram.messages[6].text, /ما الميزانية التقريبية/);
    assert.match(telegram.messages[6].text, /@alpha_crypto/);
    await processTelegramUpdate(callbackUpdate(920002, "v:ads:b:lt100", 112), deps);
    await processTelegramUpdate(callbackUpdate(920002, "v:ads:ok", 113), deps);
    const lowLead = await db
      .prepare("SELECT status, answers_json FROM validation_leads WHERE telegram_user_id = 920002")
      .first<{ status: string; answers_json: string }>();
    assert.equal(lowLead?.status, "new");
    assert.equal((JSON.parse(lowLead?.answers_json ?? "{}") as Record<string, unknown>).qualified, false);
  } finally {
    db.close();
  }
});

test("validation monetize + claim flow: owner lead, ownership code check via t.me/s and verified claim", async () => {
  const db = createTestDatabase();
  try {
    await db
      .prepare("INSERT INTO channels (username, title) VALUES ('owner_chan', 'قناة المالك')")
      .run();
    const channel = await db
      .prepare("SELECT id FROM channels WHERE username = 'owner_chan'")
      .first<{ id: number }>();
    assert.ok(channel);
    await db
      .prepare(
        `INSERT INTO snapshots
          (channel_id, run_id, captured_at, source, title, subscribers, subscribers_raw, posts_count, views_covered, gate_verdict)
         VALUES (?, 'run-owner-1', '2026-12-15T10:00:00.000Z', 't.me/s', 'قناة المالك', 5400, '5.4K', 0, 0, 'PASS')`,
      )
      .bind(channel.id)
      .run();

    const telegram = new FakeTelegram();
    let currentCode = "";
    let fetchedUrl = "";
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      fetchedUrl = url;
      if (url === "https://t.me/s/owner_chan") {
        return htmlResponse(
          `<!doctype html><html><body><div class="tgme_channel_history">أنا أستلم صفحة قناتي على ChannelScope — كود التوثيق: ${currentCode}</div></body></html>`,
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const deps = createDeps(db, telegram, fetchImpl);

    await processTelegramUpdate(messageUpdate(930001, "/start monetize_owner_chan", 200), deps);
    assert.match(telegram.messages[0].text, /هل تبيع اشتراكًا مدفوعًا/);
    assert.match(telegram.messages[0].text, /@owner_chan/);

    await processTelegramUpdate(callbackUpdate(930001, "v:mon:paid:yes", 201), deps);
    assert.match(telegram.messages[1].text, /كم تتوقع أن يكون سعر الاشتراك الشهري/);

    await processTelegramUpdate(callbackUpdate(930001, "v:mon:price:10_25", 202), deps);
    assert.match(telegram.messages[2].text, /ملخص طلبك/);
    assert.match(telegram.messages[2].text, /اشتراك مدفوع حاليًا: نعم/);

    await processTelegramUpdate(callbackUpdate(930001, "v:mon:ok", 203), deps);
    assert.match(telegram.messages[3].text, /تم تسجيل اهتمامك/);
    assert.match(telegram.messages[3].text, /@owner_chan/);

    const ownerLead = await db
      .prepare(
        "SELECT lead_type, status, channel_username, answers_json, source FROM validation_leads WHERE lead_type = 'owner'",
      )
      .first<{ lead_type: string; status: string; channel_username: string; answers_json: string; source: string }>();
    assert.ok(ownerLead);
    assert.equal(ownerLead.lead_type, "owner");
    assert.equal(ownerLead.status, "qualified");
    assert.equal(ownerLead.channel_username, "owner_chan");
    assert.equal(ownerLead.source, "start:monetize_channel");
    const ownerAnswers = JSON.parse(ownerLead.answers_json) as Record<string, unknown>;
    assert.equal(ownerAnswers.currently_paid, true);
    assert.equal(ownerAnswers.subscribers, 5400);
    assert.equal(ownerAnswers.price_id, "10_25");

    const claimButton = telegram.messages[3].reply_markup?.inline_keyboard
      .flat()
      .find((button) => button.callback_data === "v:cs:owner_chan");
    assert.ok(claimButton, "owner confirmation must offer ownership verification");

    await processTelegramUpdate(callbackUpdate(930001, "v:cs:owner_chan", 204), deps);
    const claimPrompt = telegram.messages[4].text;
    const codeMatch = claimPrompt.match(/CS-[A-Z2-9]{6}/);
    assert.ok(codeMatch, "claim prompt must include a verification code");
    currentCode = codeMatch[0];
    assert.ok(claimPrompt.includes("t.me/s/owner_chan"));
    assert.deepEqual(telegram.answers[telegram.answers.length - 1], {
      callback_query_id: "callback-204",
      text: "جارٍ تجهيز كود التوثيق",
    });

    await processTelegramUpdate(callbackUpdate(930001, "v:claim:check", 205), deps);
    assert.equal(fetchedUrl, "https://t.me/s/owner_chan");
    assert.match(telegram.messages[5].text, /تم توثيق ملكية @owner_chan/);

    const claimLead = await db
      .prepare("SELECT status, verified_at, channel_username FROM validation_leads WHERE lead_type = 'claim'")
      .first<{ status: string; verified_at: string | null; channel_username: string }>();
    assert.ok(claimLead);
    assert.equal(claimLead.status, "verified");
    assert.ok(claimLead.verified_at);
    assert.equal(claimLead.channel_username, "owner_chan");

    const verifiedEvent = await db
      .prepare("SELECT event_name FROM validation_events WHERE event_name = 'claim_verified'")
      .first<{ event_name: string }>();
    assert.equal(verifiedEvent?.event_name, "claim_verified");

    // Pending sessions are cleared after verification.
    const sessionCount = await db
      .prepare("SELECT COUNT(*) AS count FROM validation_sessions WHERE telegram_user_id = 930001")
      .first<{ count: number }>();
    assert.equal(Number(sessionCount?.count), 0);
  } finally {
    db.close();
  }
});

test("POST /api/event records validation page events and rejects invalid payloads", async () => {
  const db = createTestDatabase();
  try {
    const env = createEnv(db);
    const ok = await handleRequest(
      new Request("https://worker.example.test/api/event", {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ event: "ads_view", page: "/ads/", source: "direct" }),
      }),
      env,
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });

    const cta = await handleRequest(
      new Request("https://worker.example.test/api/event", {
        method: "POST",
        body: JSON.stringify({ event: "cta_click", page: "/ads/", source: "ads_hero" }),
      }),
      env,
    );
    assert.equal(cta.status, 200);

    const rows = await db
      .prepare("SELECT event_name, page, source FROM validation_events ORDER BY id")
      .all<{ event_name: string; page: string; source: string }>();
    assert.deepEqual(rows.results, [
      { event_name: "ads_view", page: "/ads/", source: "direct" },
      { event_name: "cta_click", page: "/ads/", source: "ads_hero" },
    ]);

    const invalidEvent = await handleRequest(
      new Request("https://worker.example.test/api/event", {
        method: "POST",
        body: JSON.stringify({ event: "lead_completed" }),
      }),
      env,
    );
    assert.equal(invalidEvent.status, 400, "page API must not accept bot-only event names");

    const invalidJson = await handleRequest(
      new Request("https://worker.example.test/api/event", { method: "POST", body: "{not json" }),
      env,
    );
    assert.equal(invalidJson.status, 400);

    const tooBig = await handleRequest(
      new Request("https://worker.example.test/api/event", { method: "POST", body: "x".repeat(4000) }),
      env,
    );
    assert.equal(tooBig.status, 400);

    const getAttempt = await handleRequest(
      new Request("https://worker.example.test/api/event", { method: "GET" }),
      env,
    );
    assert.equal(getAttempt.status, 405);
  } finally {
    db.close();
  }
});

test("Telegram client posts JSON to the Bot API and never leaks the token in errors", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return jsonResponse({ ok: true, result: { message_id: 1 } });
  }) as typeof fetch;

  const sender = createTelegramSender({
    token: "SECRET_BOT_TOKEN_123",
    apiBase: "http://127.0.0.1:8788",
    fetchImpl: fakeFetch,
  });
  await sender.sendMessage({ chat_id: 42, text: "مرحبا", parse_mode: "HTML" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8788/botSECRET_BOT_TOKEN_123/sendMessage");
  assert.deepEqual(calls[0].body, { chat_id: 42, text: "مرحبا", parse_mode: "HTML" });

  const failingSender = createTelegramSender({
    token: "SECRET_BOT_TOKEN_123",
    apiBase: "http://127.0.0.1:8788",
    fetchImpl: (async () =>
      jsonResponse({ ok: false, description: "Bad Request: chat not found" }, 400)) as typeof fetch,
  });
  await assert.rejects(
    failingSender.sendMessage({ chat_id: 42, text: "x" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Telegram sendMessage failed/);
      assert.ok(!error.message.includes("SECRET_BOT_TOKEN_123"));
      return true;
    },
  );
});
