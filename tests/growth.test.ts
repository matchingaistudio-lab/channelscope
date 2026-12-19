import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processTelegramUpdate, type BotDeps } from "../worker/src/bot.ts";
import type { Env } from "../worker/src/env.ts";
import { handleRequest } from "../worker/src/index.ts";
import { saveChannelSnapshot } from "../worker/src/repository.ts";
import type {
  AnswerCallbackQueryPayload,
  AnswerInlineQueryPayload,
  InlineQueryResultArticle,
  SendMessagePayload,
  TelegramSender,
  TelegramUpdate,
} from "../worker/src/telegram.ts";
import { loadSiteDataFromExecutor, type SiteData } from "../site/model.ts";
import { generateSiteFiles } from "../site/render.ts";
import { INDEXNOW_KEY, INDEXNOW_KEY_FILE } from "../shared/indexnow.ts";
import {
  buildIndexNowPayload,
  extractSitemapUrls,
  parseIndexNowCliOptions,
  submitIndexNow,
  submitIndexNowWithRetry,
} from "../scripts/indexnow.ts";
import {
  applyBotProfile,
  buildBotProfilePlan,
  parseBotProfileCliOptions,
} from "../scripts/telegram-profile.ts";
import {
  buildRankingIntroPost,
  parseRankingIntroCliOptions,
  publishRankingIntro,
} from "../scripts/ranking-intro.ts";
import { createTestDatabase, readTestXpub, type SqliteD1Database } from "./helpers/sqlite-d1.ts";

const FIXED_NOW = new Date("2026-12-15T14:00:00.000Z");
const BASE_URL = "https://kit.example.test";
const BOT_URL = "https://t.me/TestBot";
const SITE_BASE = "https://site.example.test";
const DAY_MS = 86_400_000;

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
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    PUBLIC_BASE_URL: BASE_URL,
    TELEGRAM_BOT_URL: BOT_URL,
    SNAPSHOT_MAX_AGE_HOURS: "24",
    ...overrides,
  };
}

function createDeps(db: SqliteD1Database, telegram: FakeTelegram, envOverrides: Partial<Env> = {}): BotDeps {
  return {
    db,
    env: createEnv(db, envOverrides),
    telegram,
    fetchImpl: (async () => {
      throw new Error("no network expected");
    }) as typeof fetch,
    now: () => FIXED_NOW,
    baseUrl: BASE_URL,
  };
}

function inlineUpdate(id: number, query: string): TelegramUpdate {
  return {
    update_id: id,
    inline_query: {
      id: `inline-${id}`,
      from: { id: 960001 + id, is_bot: false, first_name: "InlineTester" },
      query,
      offset: "",
    },
  };
}

async function seedSnapshot(
  db: SqliteD1Database,
  input: {
    username: string;
    title: string;
    subscribers: number;
    subscribersRaw?: string | null;
    views: Array<number | null>;
    capturedAt?: string;
    runId?: string;
    gateVerdict?: "PASS" | "FAIL" | null;
  },
): Promise<void> {
  await saveChannelSnapshot(db, {
    username: input.username,
    title: input.title,
    subscribers: input.subscribers,
    subscribersRaw: input.subscribersRaw === undefined ? String(input.subscribers) : input.subscribersRaw,
    posts: input.views.map((views, index) => ({
      postId: `${input.username}/${index + 1}`,
      datetime: "2026-12-15T09:00:00+00:00",
      views,
      viewsRaw: views === null ? null : String(views),
      textLength: 20,
      hasText: true,
      hasArabic: true,
    })),
    capturedAt: input.capturedAt ?? "2026-12-15T10:00:00.000Z",
    runId: input.runId ?? `${input.username}-run-1`,
    source: "t.me/s",
    gateVerdict: input.gateVerdict === undefined ? "PASS" : input.gateVerdict,
  });
}

function flattenKeyboardUrls(result: InlineQueryResultArticle): string[] {
  const urls: string[] = [];
  for (const row of result.reply_markup?.inline_keyboard ?? []) {
    for (const button of row) {
      if (button.url) urls.push(button.url);
    }
  }
  return urls;
}

test("inline mode: returns tracked PASS channels with stats + deep links, hides opted-out/FAIL and falls back to promo", async () => {
  const db = createTestDatabase();
  try {
    await seedSnapshot(db, {
      username: "alpha_crypto",
      title: "قناة <ألفا> & كريبتو",
      subscribers: 12400,
      subscribersRaw: "12.4K",
      views: [1200, 800],
      capturedAt: "2026-12-15T12:00:00.000Z",
      runId: "alpha-run-1",
    });
    await seedSnapshot(db, {
      username: "beta_news",
      title: "Beta News",
      subscribers: 5000,
      views: [300, 500],
      capturedAt: "2026-12-15T11:00:00.000Z",
      runId: "beta-run-1",
    });
    await seedSnapshot(db, {
      username: "optout_chan",
      title: "Opt Out Channel",
      subscribers: 99000,
      views: [9000],
      capturedAt: "2026-12-15T12:00:00.000Z",
      runId: "optout-run-1",
    });
    await db
      .prepare("UPDATE channels SET opted_out_at = ? WHERE username = ?")
      .bind("2026-12-14T00:00:00.000Z", "optout_chan")
      .run();
    await seedSnapshot(db, {
      username: "fail_chan",
      title: "Failed Gate Channel",
      subscribers: 88000,
      views: [8000],
      capturedAt: "2026-12-15T12:00:00.000Z",
      runId: "fail-run-1",
      gateVerdict: "FAIL",
    });
    // Latest snapshot FAIL must not replace an earlier public PASS snapshot.
    await seedSnapshot(db, {
      username: "mixed_chan",
      title: "Mixed Passed Snapshot",
      subscribers: 4000,
      views: [400],
      capturedAt: "2026-12-14T10:00:00.000Z",
      runId: "mixed-run-1",
      gateVerdict: "PASS",
    });
    await seedSnapshot(db, {
      username: "mixed_chan",
      title: "Mixed Failed Snapshot",
      subscribers: 4100,
      views: [410],
      capturedAt: "2026-12-15T10:00:00.000Z",
      runId: "mixed-run-2",
      gateVerdict: "FAIL",
    });

    const telegram = new FakeTelegram();
    const deps = createDeps(db, telegram);

    // Search by username (case-insensitive, leading @ allowed) returns stats, links and escaped HTML.
    await processTelegramUpdate(inlineUpdate(1, "@ALPHA"), deps);
    assert.equal(telegram.inlineAnswers.length, 1);
    const alphaAnswer = telegram.inlineAnswers[0];
    assert.equal(alphaAnswer.inline_query_id, "inline-1");
    assert.equal(alphaAnswer.cache_time, 60);
    assert.equal(alphaAnswer.results.length, 1);
    const alpha = alphaAnswer.results[0];
    assert.equal(alpha.id, "ch_alpha_crypto");
    assert.match(alpha.title, /@alpha_crypto/);
    assert.match(alpha.title, /قناة <ألفا> & كريبتو/);
    const alphaText = alpha.input_message_content.message_text;
    assert.match(alphaText, /قناة &lt;ألفا&gt; &amp; كريبتو/);
    assert.equal(alphaText.includes("<ألفا>"), false, "inline titles must be HTML-escaped");
    assert.match(alphaText, /12\.4K \(12,400\)/);
    assert.match(alphaText, /1,000/);
    assert.match(alphaText, /8\.1%/);
    assert.ok(alphaText.includes(`${BASE_URL}/c/alpha_crypto/`));
    const urls = flattenKeyboardUrls(alpha);
    assert.ok(urls.includes(`${BASE_URL}/c/alpha_crypto/`));
    assert.ok(urls.includes(`${BOT_URL}?start=ads_alpha_crypto`));
    assert.ok(urls.includes(`${BOT_URL}?start=monetize_alpha_crypto`));
    assert.ok(urls.includes(`${BOT_URL}?start=claim_alpha_crypto`));

    // Arabic title search works too.
    await processTelegramUpdate(inlineUpdate(2, "ألفا"), deps);
    assert.equal(telegram.inlineAnswers[1].results.length, 1);
    assert.equal(telegram.inlineAnswers[1].results[0].id, "ch_alpha_crypto");

    // Mixed channel displays the latest PASS snapshot, not the newer FAIL one.
    await processTelegramUpdate(inlineUpdate(3, "mixed"), deps);
    const mixed = telegram.inlineAnswers[2].results;
    assert.equal(mixed.length, 1);
    assert.match(mixed[0].input_message_content.message_text, /Mixed Passed Snapshot/);
    assert.equal(mixed[0].input_message_content.message_text.includes("Mixed Failed"), false);

    // Empty query lists public tracked channels by subscribers, excluding opted-out and FAIL-only channels.
    await processTelegramUpdate(inlineUpdate(4, ""), deps);
    const allIds = telegram.inlineAnswers[3].results.map((result) => result.id);
    assert.deepEqual(allIds, ["ch_alpha_crypto", "ch_beta_news", "ch_mixed_chan"]);

    // Opted-out, FAIL-only, no-match and LIKE wildcard queries all fall back to the promo card only.
    for (const [index, query] of ["optout", "fail_chan", "does_not_exist", "%"].entries()) {
      await processTelegramUpdate(inlineUpdate(10 + index, query), deps);
      const answer = telegram.inlineAnswers[4 + index];
      assert.equal(answer.results.length, 1, `query ${query} must yield only the promo card`);
      assert.equal(answer.results[0].id, "channelscope_promo");
      const serialized = JSON.stringify(answer);
      assert.equal(serialized.includes("optout_chan"), false);
      assert.equal(serialized.includes("fail_chan"), false);
    }
    assert.equal(telegram.messages.length, 0, "inline queries must never send chat messages");
  } finally {
    db.close();
  }
});

test("Media Kit adds growth CTAs and verified badge only for verified claims", async () => {
  const db = createTestDatabase();
  try {
    await seedSnapshot(db, {
      username: "verified_chan",
      title: "قناة موثّقة",
      subscribers: 8000,
      views: [700],
      capturedAt: "2026-12-15T10:00:00.000Z",
      runId: "verified-run-1",
    });
    await seedSnapshot(db, {
      username: "pending_chan",
      title: "قناة معلّقة",
      subscribers: 7000,
      views: [600],
      capturedAt: "2026-12-15T10:00:00.000Z",
      runId: "pending-run-1",
    });
    await db
      .prepare(
        `INSERT INTO validation_leads (lead_type, telegram_user_id, channel_username, status, verified_at)
         VALUES ('claim', 940001, 'Verified_Chan', 'verified', ?)`,
      )
      .bind("2026-12-15T11:00:00.000Z")
      .run();
    await db
      .prepare(
        `INSERT INTO validation_leads (lead_type, telegram_user_id, channel_username, status)
         VALUES ('claim', 940002, 'pending_chan', 'pending')`,
      )
      .run();

    const env = createEnv(db);
    const overrides = { now: () => FIXED_NOW };

    const verified = await handleRequest(
      new Request("https://kit.example.test/kit/verified_chan"),
      env,
      overrides,
    );
    assert.equal(verified.status, 200);
    assert.equal(verified.headers.get("x-channelscope-watermark"), "free");
    const verifiedHtml = await verified.text();
    assert.match(verifiedHtml, /class="pro-badge verified-badge"/);
    assert.match(verifiedHtml, /ملكية موثّقة/);
    assert.ok(verifiedHtml.includes(`${BOT_URL}?start=ads_verified_chan`), "ads CTA deep link");
    assert.ok(verifiedHtml.includes(`${BOT_URL}?start=monetize_verified_chan`), "owner CTA deep link");
    assert.ok(verifiedHtml.includes(`${BOT_URL}?start=claim_verified_chan`), "claim CTA deep link");
    assert.ok(verifiedHtml.includes(`href="${BOT_URL}"`), "media kit creation CTA");
    assert.match(verifiedHtml, /شارك الصفحة/);

    const pending = await handleRequest(
      new Request("https://kit.example.test/kit/pending_chan"),
      env,
      overrides,
    );
    assert.equal(pending.status, 200);
    const pendingHtml = await pending.text();
    assert.equal(pendingHtml.includes(`class="pro-badge verified-badge"`), false, "pending claims must not render the badge");
    assert.equal(pendingHtml.includes("ملكية موثّقة"), false, "pending claims must not show a verified badge");
  } finally {
    db.close();
  }
});

test("site: IndexNow key file, channel-specific SEO/JSON-LD, verified badge and eligible-only sitemap", async () => {
  const db = createTestDatabase();
  try {
    const maliciousTitle = 'قناة <script>alert(1)</script> & "كريبتو"';
    for (let day = 0; day < 7; day += 1) {
      const capturedAt = new Date(Date.parse("2026-12-09T10:00:00.000Z") + day * DAY_MS).toISOString();
      await seedSnapshot(db, {
        username: "verified_seo",
        title: maliciousTitle,
        subscribers: 10_000 + day * 500,
        subscribersRaw: `${(10 + day * 0.5).toFixed(1)}K`,
        views: [1000 + day * 120],
        capturedAt,
        runId: `verified-seo-run-${day}`,
      });
    }
    await seedSnapshot(db, {
      username: "plain_chan",
      title: "قناة عادية",
      subscribers: 3000,
      views: [300],
      capturedAt: "2026-12-15T10:00:00.000Z",
      runId: "plain-run-1",
    });
    for (let day = 0; day < 7; day += 1) {
      const capturedAt = new Date(Date.parse("2026-12-09T10:00:00.000Z") + day * DAY_MS).toISOString();
      await seedSnapshot(db, {
        username: "hidden_optout",
        title: "قناة منسحبة",
        subscribers: 20_000 + day * 100,
        views: [2000 + day * 100],
        capturedAt,
        runId: `hidden-optout-run-${day}`,
      });
    }
    await db
      .prepare("UPDATE channels SET opted_out_at = ? WHERE username = ?")
      .bind("2026-12-14T00:00:00.000Z", "hidden_optout")
      .run();
    await db
      .prepare(
        `INSERT INTO validation_leads (lead_type, telegram_user_id, channel_username, status, verified_at)
         VALUES ('claim', 950001, 'verified_seo', 'verified', '2026-12-15T09:00:00.000Z')`,
      )
      .run();

    const data: SiteData = await loadSiteDataFromExecutor(async (sql) => {
      return (await db.prepare(sql).all()).results;
    }, FIXED_NOW);
    const files = generateSiteFiles(data, { baseUrl: SITE_BASE, botUrl: BOT_URL });

    // IndexNow verification key file is generated at the site root.
    assert.equal(files.get(INDEXNOW_KEY_FILE), INDEXNOW_KEY);
    assert.equal(INDEXNOW_KEY_FILE, `${INDEXNOW_KEY}.txt`);

    const verified = data.channels.find((channel) => channel.username === "verified_seo");
    assert.equal(verified?.verified, true);
    assert.equal(verified?.indexable, true);
    const plain = data.channels.find((channel) => channel.username === "plain_chan");
    assert.equal(plain?.verified, false);
    assert.equal(plain?.indexable, false);

    const html = files.get("c/verified_seo/index.html");
    assert.ok(html);
    assert.match(html, /<meta name="robots" content="index, follow" \/>/);
    assert.match(html, /<title>قناة &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;كريبتو&quot; — Media Kit وتحليلات القناة \| ChannelScope<\/title>/);
    assert.match(html, /<meta name="description" content="Media Kit عام لقناة /);
    assert.ok(html.includes("@verified_seo"));
    assert.equal(html.includes("<script>alert(1)</script>"), false, "titles must be escaped in HTML");
    assert.match(html, /verified-badge/);
    assert.match(html, /ملكية القناة موثّقة عبر ChannelScope/);
    assert.match(html, /"@type":"ProfilePage"/);
    assert.match(html, /"dateModified":"2026-12-15T10:00:00.000Z"/);
    const jsonLdMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(jsonLdMatch, "channel page must embed JSON-LD");
    assert.equal(jsonLdMatch[1].includes("<"), false, "JSON-LD must escape angle brackets");
    const jsonLd = JSON.parse(jsonLdMatch[1]) as {
      "@type": string;
      mainEntity: { "@type": string; name: string; alternateName: string; url: string };
    };
    assert.equal(jsonLd["@type"], "ProfilePage");
    assert.equal(jsonLd.mainEntity["@type"], "Organization");
    assert.equal(jsonLd.mainEntity.name, maliciousTitle);
    assert.equal(jsonLd.mainEntity.alternateName, "@verified_seo");
    assert.equal(jsonLd.mainEntity.url, "https://t.me/verified_seo");

    // Non-indexable channel: no verified badge, noindex robots.
    const plainHtml = files.get("c/plain_chan/index.html");
    assert.ok(plainHtml);
    assert.match(plainHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.equal(plainHtml.includes("verified-badge"), false);
    assert.equal(files.has("c/hidden_optout/index.html"), false);

    // Home page lists the verified channel with a badge and JSON-LD WebSite.
    const homeHtml = files.get("index.html");
    assert.ok(homeHtml);
    assert.match(homeHtml, /"@type":"WebSite"/);
    assert.match(homeHtml, /verified-mark/);
    assert.match(homeHtml, /ملكية موثّقة/);

    // sitemap.xml/robots.txt include only eligible pages; IndexNow receives only those URLs.
    const sitemap = files.get("sitemap.xml");
    assert.ok(sitemap);
    const urls = extractSitemapUrls(sitemap);
    assert.ok(urls.includes(`${SITE_BASE}/`));
    assert.ok(urls.includes(`${SITE_BASE}/ads/`));
    assert.ok(urls.includes(`${SITE_BASE}/monetize/`));
    assert.ok(urls.includes(`${SITE_BASE}/c/verified_seo/`));
    assert.equal(urls.includes(`${SITE_BASE}/c/plain_chan/`), false);
    assert.equal(urls.includes(`${SITE_BASE}/c/hidden_optout/`), false);
    assert.match(files.get("robots.txt") ?? "", /Sitemap: https:\/\/site\.example\.test\/sitemap\.xml/);

    const payload = buildIndexNowPayload(urls, INDEXNOW_KEY);
    assert.equal(payload.host, "site.example.test");
    assert.equal(payload.key, INDEXNOW_KEY);
    assert.equal(payload.keyLocation, `${SITE_BASE}/${INDEXNOW_KEY}.txt`);
    assert.deepEqual(payload.urlList, urls);
    assert.throws(() => buildIndexNowPayload([...urls, "https://other.example/x"], INDEXNOW_KEY), /single host/);
    assert.throws(() => buildIndexNowPayload(urls, "short"), /8-128/);
  } finally {
    db.close();
  }
});

test("IndexNow script submits sitemap URLs to the endpoint and fails on rejection; dry-run touches no network", async () => {
  const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
    return new Response("", { status: 200 });
  }) as typeof fetch;

  const payload = buildIndexNowPayload(
    ["https://site.example.test/", "https://site.example.test/c/alpha/"],
    INDEXNOW_KEY,
  );
  const result = await submitIndexNow(payload, { fetchImpl: okFetch });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.indexnow.org/indexnow");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, payload);

  const rejectFetch = (async () => new Response("key file not found", { status: 403 })) as typeof fetch;
  await assert.rejects(
    () => submitIndexNow(payload, { fetchImpl: rejectFetch }),
    /HTTP 403.*key file not found/,
  );

  // Retry wrapper: recovers when the key file becomes visible on a later attempt, fails closed after max attempts.
  let retryAttempt = 0;
  const flakyFetch = (async () => {
    retryAttempt += 1;
    if (retryAttempt < 3) return new Response("key file not found yet", { status: 403 });
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const retried = await submitIndexNowWithRetry(payload, {
    fetchImpl: flakyFetch,
    attempts: 3,
    retryDelayMs: 5,
    sleep: async () => {},
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.attempts, 3);
  assert.equal(retryAttempt, 3);
  await assert.rejects(
    () =>
      submitIndexNowWithRetry(payload, {
        fetchImpl: rejectFetch,
        attempts: 2,
        retryDelayMs: 1,
        sleep: async () => {},
      }),
    /HTTP 403/,
  );

  const cli = parseIndexNowCliOptions(["--dry-run"]);
  assert.ok(cli);
  assert.equal(cli.dryRun, true);
  assert.match(cli.sitemapPath, /site[\\/]dist[\\/]sitemap\.xml$/);
  assert.equal(cli.key, INDEXNOW_KEY);
  assert.equal(parseIndexNowCliOptions(["--help"]), null);

  // Real CLI dry-run prints the payload and exits 0 without network or secrets.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "channelscope-indexnow-"));
  try {
    const sitemapPath = path.join(tempDir, "sitemap.xml");
    await writeFile(
      sitemapPath,
      `<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>${SITE_BASE}/</loc></url><url><loc>${SITE_BASE}/c/alpha/</loc></url></urlset>`,
      "utf8",
    );
    const run = spawnSync(
      process.execPath,
      [path.join(process.cwd(), "scripts", "indexnow.ts"), "--dry-run", "--sitemap", sitemapPath],
      { encoding: "utf8", env: { ...process.env, TELEGRAM_BOT_TOKEN: "" } },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /"host": "site\.example\.test"/);
    assert.match(run.stdout, /"keyLocation": "https:\/\/site\.example\.test\/channelscope2026indexnow\.txt"/);
    assert.match(run.stdout, /2 URL\(s\)/);
    assert.match(run.stdout, /DRY RUN:.*no request sent/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("bot profile: plan + apply via Bot API, errors never leak the bot token", async () => {
  const plan = buildBotProfilePlan();
  assert.deepEqual(
    plan.map((step) => step.method),
    ["setMyName", "setMyShortDescription", "setMyDescription", "setMyCommands"],
  );
  const description = plan.find((step) => step.method === "setMyDescription")?.payload.description;
  assert.equal(typeof description, "string");
  assert.match(String(description), /Media Kit/);
  assert.match(String(description), /Inline/);
  assert.match(String(description), /USDT/);
  const commands = plan.find((step) => step.method === "setMyCommands")?.payload.commands;
  assert.ok(Array.isArray(commands));
  assert.ok(commands.some((command) => (command as { command: string }).command === "start"));

  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const token = "123456:SECRET_BOT_TOKEN_VALUE";
  const completed = await applyBotProfile({ token, apiBase: "https://tg.example.test", fetchImpl: okFetch });
  assert.deepEqual(completed, ["setMyName", "setMyShortDescription", "setMyDescription", "setMyCommands"]);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, `https://tg.example.test/bot${token}/setMyName`);

  const failFetch = (async (input: string | URL | Request) => {
    if (String(input).includes("setMyDescription")) {
      return new Response(
        JSON.stringify({ ok: false, description: `rejected token ${token} payload` }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  await assert.rejects(
    () => applyBotProfile({ token, apiBase: "https://tg.example.test", fetchImpl: failFetch }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(token), false, "token must be redacted from errors");
      assert.match(error.message, /HTTP 400/);
      return true;
    },
  );

  const cli = parseBotProfileCliOptions(["--dry-run"]);
  assert.ok(cli);
  assert.equal(cli.dryRun, true);
  assert.equal(parseBotProfileCliOptions(["--help"]), null);
});

test("ranking-channel intro post: built with links, dry-run makes no network call, real send pins message", async () => {
  const post = buildRankingIntroPost({ siteBaseUrl: SITE_BASE, botUrl: BOT_URL });
  assert.match(post.text, /ChannelScope/);
  assert.match(post.text, /Media Kit/);
  assert.ok(post.text.includes(`${SITE_BASE}/`));
  assert.ok(post.text.includes(BOT_URL));
  assert.match(post.text, /@TestBot/);
  const urls = post.replyMarkup.inline_keyboard.flat().map((button) => button.url);
  assert.ok(urls.includes(BOT_URL));
  assert.ok(urls.includes(`${SITE_BASE}/ads/`));
  assert.ok(urls.includes(`${SITE_BASE}/monetize/`));

  const dryFetch = (async () => {
    throw new Error("network must not be called in dry-run");
  }) as typeof fetch;
  const dry = await publishRankingIntro({
    dryRun: true,
    siteBaseUrl: SITE_BASE,
    botUrl: BOT_URL,
    telegramToken: "SECRET",
    chatId: "-100123",
    fetchImpl: dryFetch,
  });
  assert.equal(dry.sent, false);
  assert.equal(dry.pinned, false);
  assert.equal(dry.messageId, null);

  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const token = "123456:INTRO_SECRET";
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    if (url.endsWith("/sendMessage")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/pinChatMessage")) {
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const published = await publishRankingIntro({
    dryRun: false,
    siteBaseUrl: SITE_BASE,
    botUrl: BOT_URL,
    telegramToken: token,
    chatId: "-100999",
    apiBase: "https://tg.example.test",
    fetchImpl: okFetch,
  });
  assert.equal(published.sent, true);
  assert.equal(published.pinned, true);
  assert.equal(published.messageId, 42);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `https://tg.example.test/bot${token}/sendMessage`);
  assert.equal(calls[0].body.chat_id, "-100999");
  assert.equal(calls[0].body.parse_mode, "HTML");
  assert.equal(calls[1].url, `https://tg.example.test/bot${token}/pinChatMessage`);
  assert.equal(calls[1].body.message_id, 42);
  assert.equal(calls[1].body.disable_notification, true);

  const cli = parseRankingIntroCliOptions(["--dry-run", "--site-base-url", SITE_BASE, "--bot-url", BOT_URL]);
  assert.ok(cli);
  assert.equal(cli.dryRun, true);
  assert.equal(cli.siteBaseUrl, SITE_BASE);
  assert.equal(cli.botUrl, BOT_URL);
  assert.equal(parseRankingIntroCliOptions(["--help"]), null);
});

test("Worker site mirror serves the IndexNow key file path and routes Telegram inline queries", async () => {
  const db = createTestDatabase();
  try {
    const mirrorEnv = createEnv(db, { SITE_MIRROR_ORIGIN: "https://pages.example.test" });
    const mirrorFetch = (async (input: string | URL | Request) => {
      if (String(input) === `https://pages.example.test/${INDEXNOW_KEY_FILE}`) {
        return new Response(INDEXNOW_KEY, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const keyResponse = await handleRequest(
      new Request(`https://mirror.example.workers.dev/${INDEXNOW_KEY_FILE}`),
      mirrorEnv,
      { fetchImpl: mirrorFetch },
    );
    assert.equal(keyResponse.status, 200);
    assert.equal(keyResponse.headers.get("x-channelscope-mirror"), "pages");
    assert.equal(await keyResponse.text(), INDEXNOW_KEY);

    await seedSnapshot(db, {
      username: "hook_chan",
      title: "Hook Channel",
      subscribers: 2200,
      views: [220],
      capturedAt: "2026-12-15T10:00:00.000Z",
      runId: "hook-run-1",
    });
    const telegram = new FakeTelegram();
    const webhookEnv = createEnv(db, { PUBLIC_BASE_URL: "https://mirror.example.workers.dev" });
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const webhookFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const webhookResponse = await handleRequest(
      new Request("https://mirror.example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret",
        },
        body: JSON.stringify(inlineUpdate(77, "hook")),
      }),
      webhookEnv,
      { telegram, fetchImpl: webhookFetch, now: () => FIXED_NOW },
    );
    assert.equal(webhookResponse.status, 200);
    assert.equal(telegram.inlineAnswers.length, 1);
    assert.equal(telegram.inlineAnswers[0].results[0].id, "ch_hook_chan");
    assert.equal(sent.length, 0, "processing the webhook uses the provided sender, not direct network");
  } finally {
    db.close();
  }
});
