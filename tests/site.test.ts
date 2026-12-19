import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildLeaderboardPost, publishLeaderboard } from "../site/leaderboard.ts";
import { loadSiteDataFromExecutor, type SiteData } from "../site/model.ts";
import { generateSiteFiles } from "../site/render.ts";
import { readSchemaSql } from "./helpers/sqlite-d1.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXED_NOW = new Date("2026-12-15T14:00:00.000Z");
const BASE_MS = Date.parse("2026-12-01T00:00:00.000Z");
const DAY_MS = 86_400_000;
const SITE_BASE = "https://site.example.test";
const BOT_URL = "https://t.me/TestBot";

interface SeedSnapshot {
  day: number;
  subscribers: number | null;
  views: Array<number | null>;
  gate?: "PASS" | "FAIL" | null;
}

interface SeedChannelInput {
  username: string;
  title?: string;
  optedOut?: boolean;
  snapshots: SeedSnapshot[];
}

function createRawDb(filePath = ":memory:"): DatabaseSync {
  const raw = new DatabaseSync(filePath);
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec(readSchemaSql());
  return raw;
}

function seedChannel(raw: DatabaseSync, input: SeedChannelInput): void {
  const title = input.title ?? `قناة ${input.username}`;
  raw
    .prepare("INSERT INTO channels (username, title, opted_out_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(
      input.username,
      title,
      input.optedOut ? "2026-12-14T00:00:00.000Z" : null,
      "2026-12-01T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
    );
  const channelRow = raw.prepare("SELECT id FROM channels WHERE username = ?").get(input.username) as
    | { id?: number }
    | undefined;
  if (!channelRow || typeof channelRow.id !== "number") throw new Error("seed channel failed");
  const channelId = channelRow.id;

  input.snapshots.forEach((snapshot, snapshotIndex) => {
    const capturedAt = new Date(BASE_MS + snapshot.day * DAY_MS).toISOString();
    const runId = `${input.username}-run-${snapshot.day}-${snapshotIndex}`;
    const gateVerdict = snapshot.gate === undefined ? "PASS" : snapshot.gate;
    const viewsCovered = snapshot.views.filter((views) => views !== null).length;
    raw
      .prepare(
        `INSERT INTO snapshots
          (channel_id, run_id, captured_at, source, title, subscribers, subscribers_raw, posts_count, views_covered, gate_verdict)
         VALUES (?, ?, ?, 't.me/s', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        channelId,
        runId,
        capturedAt,
        title,
        snapshot.subscribers,
        snapshot.subscribers === null ? null : String(snapshot.subscribers),
        snapshot.views.length,
        viewsCovered,
        gateVerdict,
      );
    const snapshotRow = raw
      .prepare("SELECT id FROM snapshots WHERE run_id = ? AND channel_id = ?")
      .get(runId, channelId) as { id?: number } | undefined;
    if (!snapshotRow || typeof snapshotRow.id !== "number") throw new Error("seed snapshot failed");
    const snapshotId: number = snapshotRow.id;

    snapshot.views.forEach((views, postIndex) => {
      const postedAt = new Date(BASE_MS + snapshot.day * DAY_MS - (postIndex + 1) * 3_600_000).toISOString();
      raw
        .prepare(
          `INSERT INTO posts
            (snapshot_id, channel_id, post_id, telegram_message_id, posted_at, views, views_raw, text_length, has_text, has_arabic)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
        )
        .run(
          snapshotId,
          channelId,
          `${input.username}/${snapshot.day}-${postIndex}`,
          snapshot.day * 100 + postIndex,
          postedAt,
          views,
          views === null ? null : String(views),
          42,
        );
    });
  });
}

function growingSnapshots(count: number, baseSubs: number, stepSubs: number, baseViews: number): SeedSnapshot[] {
  return Array.from({ length: count }, (_, index) => ({
    day: index + 1,
    subscribers: baseSubs + index * stepSubs,
    views: [baseViews + index * 25],
  }));
}

async function loadFromRaw(raw: DatabaseSync): Promise<SiteData> {
  return loadSiteDataFromExecutor(async (sql) => {
    return raw.prepare(sql).all() as unknown as Record<string, unknown>[];
  }, FIXED_NOW);
}

function siteFiles(data: SiteData): Map<string, string> {
  return generateSiteFiles(data, { baseUrl: SITE_BASE, botUrl: BOT_URL });
}

test("channel pages are noindex below 7 PASS snapshots and index,follow at 7+", async () => {
  const raw = createRawDb();
  try {
    seedChannel(raw, { username: "alpha_crypto", snapshots: growingSnapshots(7, 10_000, 500, 1_000) });
    seedChannel(raw, { username: "beta_news", snapshots: growingSnapshots(6, 10_000, 500, 1_000) });
    const gateSnapshots = growingSnapshots(6, 8_000, 400, 800);
    gateSnapshots.push({ day: 7, subscribers: 10_500, views: [1_500], gate: "FAIL" });
    seedChannel(raw, { username: "delta_gate", snapshots: gateSnapshots });
    seedChannel(raw, { username: "gamma_chan", snapshots: growingSnapshots(7, 5_000, 300, 600) });
    seedChannel(raw, { username: "fresh_chan", snapshots: growingSnapshots(1, 2_000, 0, 300) });
    seedChannel(raw, {
      username: "optout_chan",
      optedOut: true,
      snapshots: growingSnapshots(8, 9_000, 500, 900),
    });
    seedChannel(raw, {
      username: "live_preview_chan",
      snapshots: growingSnapshots(8, 9_000, 500, 900).map((snapshot) => ({ ...snapshot, gate: null })),
    });

    const data = await loadFromRaw(raw);
    const byName = new Map(data.channels.map((channel) => [channel.username, channel]));

    assert.equal(byName.get("alpha_crypto")?.snapshotCount, 7);
    assert.equal(byName.get("alpha_crypto")?.indexable, true);
    assert.equal(byName.get("beta_news")?.snapshotCount, 6);
    assert.equal(byName.get("beta_news")?.indexable, false);
    assert.equal(byName.get("delta_gate")?.snapshotCount, 6, "FAIL snapshots must not count toward indexing");
    assert.equal(byName.get("delta_gate")?.indexable, false);
    assert.equal(byName.get("fresh_chan")?.indexable, false);
    assert.equal(byName.has("optout_chan"), false, "opted-out channels must never enter site data");
    assert.equal(
      byName.has("live_preview_chan"),
      false,
      "bot live previews without a PASS gate verdict must never become public site pages",
    );

    const files = siteFiles(data);
    assert.ok(files.has("index.html"));
    assert.ok(files.has("sitemap.xml"));
    assert.ok(files.has("robots.txt"));
    assert.ok(files.has("assets/style.css"));
    assert.ok(files.has("404.html"));
    assert.ok(files.has("_headers"));

    const alphaHtml = files.get("c/alpha_crypto/index.html");
    const betaHtml = files.get("c/beta_news/index.html");
    const deltaHtml = files.get("c/delta_gate/index.html");
    const freshHtml = files.get("c/fresh_chan/index.html");
    assert.ok(alphaHtml && betaHtml && deltaHtml && freshHtml);

    assert.match(alphaHtml, /<html lang="ar" dir="rtl">/);
    assert.match(alphaHtml, /<meta name="robots" content="index, follow" \/>/);
    assert.doesNotMatch(alphaHtml, /noindex/);
    assert.match(alphaHtml, /<link rel="canonical" href="https:\/\/site\.example\.test\/c\/alpha_crypto\/" \/>/);
    assert.ok(
      alphaHtml.includes('href="https://t.me/TestBot?start=ch_alpha_crypto"'),
      "channel page must deep-link owners into the bot prefilled with the channel",
    );
    assert.ok(
      alphaHtml.includes(
        'href="https://t.me/share/url?url=https%3A%2F%2Fsite.example.test%2Fc%2Falpha_crypto%2F&amp;text=Media%20Kit',
      ),
      "channel page must expose a one-click Telegram share link",
    );

    for (const [label, html] of [
      ["6 snapshots", betaHtml],
      ["6 PASS + 1 FAIL snapshot", deltaHtml],
      ["1 snapshot", freshHtml],
    ] as const) {
      assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/, `${label} must be noindex`);
      assert.doesNotMatch(html, /index, follow/, `${label} must not be indexable`);
    }

    assert.equal(files.has("c/optout_chan/index.html"), false, "opted-out channel page must not be generated");
    assert.equal(files.has("c/live_preview_chan/index.html"), false, "live preview page must not be generated");

    const sitemap = files.get("sitemap.xml");
    assert.ok(sitemap);
    assert.ok(sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
    assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.ok(sitemap.trimEnd().endsWith("</urlset>"));
    assert.equal((sitemap.match(/<url>/g) ?? []).length, 5, "sitemap must contain home + ads + monetize + only indexable channels");
    assert.equal((sitemap.match(/<\/url>/g) ?? []).length, 5);
    assert.match(sitemap, /<loc>https:\/\/site\.example\.test\/<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/site\.example\.test\/ads\/<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/site\.example\.test\/monetize\/<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/site\.example\.test\/c\/alpha_crypto\/<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/site\.example\.test\/c\/gamma_chan\/<\/loc>/);
    for (const excluded of ["beta_news", "delta_gate", "fresh_chan", "optout_chan", "live_preview_chan"]) {
      assert.equal(sitemap.includes(excluded), false, `sitemap must exclude ${excluded}`);
    }
    for (const block of sitemap.match(/<url>[\s\S]*?<\/url>/g) ?? []) {
      assert.match(block, /<loc>https?:\/\/[^<]+<\/loc>/);
      assert.match(block, /<lastmod>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z<\/lastmod>/);
    }
    assert.equal(sitemap.includes("& "), false, "sitemap must remain well-formed XML");

    const robots = files.get("robots.txt");
    assert.equal(
      robots,
      "User-agent: *\nAllow: /\n\nSitemap: https://site.example.test/sitemap.xml\n",
    );
  } finally {
    raw.close();
  }
});

test("home page renders the 30-second Media Kit tool, leaderboard and escapes titles", async () => {
  const raw = createRawDb();
  try {
    seedChannel(raw, {
      username: "alpha_crypto",
      title: "ألفا & <crypto>",
      snapshots: growingSnapshots(7, 10_000, 500, 1_000),
    });
    seedChannel(raw, { username: "hidden_chan", optedOut: true, snapshots: growingSnapshots(7, 5_000, 200, 500) });
    seedChannel(raw, { username: "no_data_chan", snapshots: [] });

    const data = await loadFromRaw(raw);
    const files = siteFiles(data);
    const home = files.get("index.html");
    assert.ok(home);

    assert.match(home, /<html lang="ar" dir="rtl">/);
    assert.match(home, /<meta name="robots" content="index, follow" \/>/);
    assert.ok(home.includes("أنشئ Media Kit لقناتك في 30 ثانية"));
    assert.ok(home.includes("أفضل قنوات الكريبتو العربية"));
    assert.ok(home.includes(`href="${BOT_URL}"`));
    assert.ok(home.includes('href="/c/alpha_crypto/"'));
    assert.ok(home.includes('href="/ads/"'));
    assert.ok(home.includes('href="/monetize/"'));
    assert.ok(home.includes("تجربة 10 أيام"));
    assert.ok(home.includes("ألفا &amp; &lt;crypto&gt;"));
    assert.equal(home.includes("<crypto>"), false, "titles must be HTML-escaped");
    assert.equal(home.includes("hidden_chan"), false, "opted-out channel must not be listed");
    assert.equal(home.includes("no_data_chan"), false, "channels without snapshots must not be listed");
    assert.equal(files.has("c/no_data_chan/index.html"), false);

    const alphaHtml = files.get("c/alpha_crypto/index.html");
    assert.ok(alphaHtml);
    assert.ok(alphaHtml.includes("ألفا &amp; &lt;crypto&gt;"));
    assert.ok(alphaHtml.includes('href="/assets/style.css"'));
    assert.ok(alphaHtml.includes(`href="${BOT_URL}"`));
    assert.ok(alphaHtml.includes(`${BOT_URL}?start=ads_alpha_crypto`), "channel page must deep-link advertisers with the channel");
    assert.ok(alphaHtml.includes(`${BOT_URL}?start=monetize_alpha_crypto`), "channel page must deep-link the owner subscription trial");
    assert.ok(alphaHtml.includes(`${BOT_URL}?start=claim_alpha_crypto`), "channel page must deep-link ownership verification");
    assert.equal(alphaHtml.includes('style="'), false, "pages must not use inline styles blocked by CSP");
    assert.ok(files.get("404.html")?.includes("noindex, nofollow"));
    assert.ok(files.get("_headers")?.includes("X-Content-Type-Options: nosniff"));
  } finally {
    raw.close();
  }
});

test("validation landing pages /ads and /monetize render top channels, bot deep links and tracking", async () => {
  const raw = createRawDb();
  try {
    const letters = ["a", "b", "c", "d", "e", "f", "g"];
    letters.forEach((letter, index) => {
      seedChannel(raw, {
        username: `ads_chan_${letter}`,
        title: letter === "a" ? "قناة <إعلان> & كريبتو" : `قناة إعلان ${letter.toUpperCase()}`,
        snapshots: growingSnapshots(2, 20_000 - index * 1_000, 100, 1_000),
      });
    });
    seedChannel(raw, { username: "tiny_ads_x", snapshots: growingSnapshots(2, 200, 0, 50) });
    seedChannel(raw, {
      username: "optout_ads_x",
      optedOut: true,
      snapshots: growingSnapshots(2, 900_000, 100, 1_000),
    });

    const data = await loadFromRaw(raw);
    const files = siteFiles(data);
    const ads = files.get("ads/index.html");
    const monetize = files.get("monetize/index.html");
    const track = files.get("assets/track.js");
    assert.ok(ads && monetize && track);

    assert.match(ads, /<html lang="ar" dir="rtl">/);
    assert.match(ads, /<meta name="robots" content="index, follow" \/>/);
    assert.match(ads, /<link rel="canonical" href="https:\/\/site\.example\.test\/ads\/" \/>/);
    assert.ok(ads.includes("أعلن في أفضل قنوات الكريبتو العربية"));
    assert.ok(ads.includes("تجربة 10 أيام"));
    assert.ok(ads.includes(`${BOT_URL}?start=ads`), "ads page must deep-link the advertiser flow");
    assert.ok(ads.includes("قناة &lt;إعلان&gt; &amp; كريبتو"));
    assert.equal(ads.includes("<إعلان>"), false, "title must be HTML-escaped on ads page");
    assert.ok(ads.includes("ads_chan_f"), "top 6 channels by subscribers must be shown");
    assert.equal(ads.includes("ads_chan_g"), false, "7th channel must be outside top 6");
    assert.equal(ads.includes("tiny_ads_x"), false, "low-subscriber channels are outside top 6");
    assert.equal(ads.includes("optout_ads_x"), false, "opted-out channel must never be shown");
    assert.equal(ads.includes("900K"), false, "opted-out channel stats must never leak");

    assert.match(monetize, /<html lang="ar" dir="rtl">/);
    assert.match(monetize, /<meta name="robots" content="index, follow" \/>/);
    assert.match(monetize, /<link rel="canonical" href="https:\/\/site\.example\.test\/monetize\/" \/>/);
    assert.ok(monetize.includes("حوّل قناتك إلى دخل شهري"));
    assert.ok(monetize.includes("تجربة 10 أيام"));
    assert.ok(monetize.includes(`${BOT_URL}?start=monetize`), "monetize page must deep-link the owner flow");
    assert.ok(monetize.includes("$19"));
    assert.equal(monetize.includes("optout_ads_x"), false);

    assert.ok(ads.includes('src="/assets/track.js"'));
    assert.ok(ads.includes('data-event="ads_view"'));
    assert.ok(monetize.includes('data-event="monetize_view"'));
    assert.ok(track.includes("/api/event"));
    assert.ok(track.includes("sendBeacon"));
    assert.ok(track.includes("cta_click"));
  } finally {
    raw.close();
  }
});

test("ranking ignores tiny channels below the minimum subscriber threshold", async () => {
  const raw = createRawDb();
  try {
    seedChannel(raw, { username: "tiny_chan", snapshots: growingSnapshots(2, 100, 50, 900) });
    seedChannel(raw, { username: "real_chan", snapshots: growingSnapshots(2, 5_000, 500, 800) });
    const data = await loadFromRaw(raw);
    const rankedNames = data.ranked.map((channel) => channel.username);
    assert.deepEqual(rankedNames, ["real_chan"]);
  } finally {
    raw.close();
  }
});

test("leaderboard post picks top 5 by growth + engagement with escaped titles and bot link", async () => {
  const raw = createRawDb();
  try {
    const letters = ["a", "b", "c", "d", "e", "f"];
    letters.forEach((letter, index) => {
      seedChannel(raw, {
        username: `rank_${letter}`,
        title: letter === "f" ? "قناة <b>الأولى</b> & الرائدة" : `قناة الترتيب ${letter.toUpperCase()}`,
        snapshots: [
          { day: 1, subscribers: 10_000, views: [500 + index * 100] },
          { day: 2, subscribers: 10_000 + index * 1_000, views: [500 + index * 100] },
        ],
      });
    });
    seedChannel(raw, { username: "optout_rank", optedOut: true, snapshots: growingSnapshots(2, 1_000, 9_000, 9_000) });

    const data = await loadFromRaw(raw);
    const post = buildLeaderboardPost(data, {
      period: "weekly",
      siteBaseUrl: SITE_BASE,
      botUrl: BOT_URL,
      now: FIXED_NOW,
    });

    assert.deepEqual(
      post.channels.map((channel) => channel.username),
      ["rank_f", "rank_e", "rank_d", "rank_c", "rank_b"],
    );
    for (let index = 1; index < post.channels.length; index += 1) {
      assert.ok(post.channels[index - 1].score >= post.channels[index].score);
    }
    assert.ok(post.text.includes("أفضل 5 قنوات كريبتو عربية"));
    assert.ok(post.text.includes("التقرير الأسبوعي"));
    assert.ok(post.text.includes("2026-12-15"));
    assert.ok(post.text.includes("&lt;b&gt;الأولى&lt;/b&gt; &amp; الرائدة"));
    assert.equal(post.text.includes("<b>الأولى</b>"), false, "channel title markup must be escaped in HTML post");
    assert.equal(post.text.includes("& الرائدة"), false, "ampersands in titles must be escaped");
    assert.ok(post.text.includes(`href="${BOT_URL}"`));
    assert.ok(post.text.includes(`href="${SITE_BASE}/c/rank_f/"`));
    assert.ok(post.text.includes(`href="${SITE_BASE}/ads/"`), "leaderboard must link advertisers to /ads/");
    assert.ok(post.text.includes(`href="${SITE_BASE}/monetize/"`), "leaderboard must link owners to /monetize/");
    assert.ok(post.text.includes(`href="${BOT_URL}?start=ch_rank_f"`), "each ranked channel must deep-link owners into the bot");
    assert.ok(post.text.includes("هل هي قناتك؟"));
    assert.equal(post.replyMarkup.inline_keyboard[0][0].url, BOT_URL);
    assert.equal(post.replyMarkup.inline_keyboard[0][1].url, `${SITE_BASE}/`);
    assert.ok(post.text.includes("النمو:"));
    assert.ok(post.text.includes("التفاعل:"));
    assert.equal(post.text.includes("@rank_a"), false, "6th channel must be outside the top 5");
    assert.equal(post.text.includes("@optout_rank"), false);
    assert.equal(post.text.includes("@rank_f?start="), false, "deep links must target the bot, not the handle");

    const smaller = buildLeaderboardPost(data, {
      period: "daily",
      limit: 3,
      siteBaseUrl: SITE_BASE,
      botUrl: BOT_URL,
      now: FIXED_NOW,
    });
    assert.equal(smaller.channels.length, 3);
    assert.ok(smaller.text.includes("التقرير اليومي"));
    assert.ok(smaller.text.includes("أفضل 3 قنوات"));
  } finally {
    raw.close();
  }
});

test("publishLeaderboard --dry-run performs no network call; real send uses Bot API safely", async () => {
  const raw = createRawDb();
  try {
    seedChannel(raw, { username: "dry_alpha", snapshots: growingSnapshots(2, 5_000, 500, 700) });
    seedChannel(raw, { username: "dry_beta", snapshots: growingSnapshots(2, 4_000, 200, 500) });
    const data = await loadFromRaw(raw);

    let fetchCalled = false;
    const forbiddenFetch = (async () => {
      fetchCalled = true;
      throw new Error("network must not be called in dry-run");
    }) as unknown as typeof fetch;

    const dry = await publishLeaderboard({
      data,
      dryRun: true,
      fetchImpl: forbiddenFetch,
      siteBaseUrl: SITE_BASE,
      botUrl: BOT_URL,
      now: FIXED_NOW,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.sent, false);
    assert.equal(fetchCalled, false);
    assert.equal(dry.channels.length, 2);
    assert.ok(dry.post.includes(BOT_URL));

    await assert.rejects(
      publishLeaderboard({
        data,
        dryRun: false,
        telegramToken: "",
        chatId: "",
        fetchImpl: forbiddenFetch,
        siteBaseUrl: SITE_BASE,
        botUrl: BOT_URL,
      }),
      /TELEGRAM_BOT_TOKEN is not configured/,
    );
    await assert.rejects(
      publishLeaderboard({
        data,
        dryRun: false,
        telegramToken: "TEST_TOKEN",
        chatId: "",
        fetchImpl: forbiddenFetch,
        siteBaseUrl: SITE_BASE,
        botUrl: BOT_URL,
      }),
      /TELEGRAM_LEADERBOARD_CHAT_ID is not configured/,
    );
    assert.equal(fetchCalled, false);

    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const sent = await publishLeaderboard({
      data,
      dryRun: false,
      telegramToken: "TEST_TOKEN",
      chatId: "@test_rank",
      apiBase: "https://telegram.example.test",
      fetchImpl: okFetch,
      siteBaseUrl: SITE_BASE,
      botUrl: BOT_URL,
      now: FIXED_NOW,
    });
    assert.equal(sent.sent, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://telegram.example.test/botTEST_TOKEN/sendMessage");
    assert.equal(requests[0].body.chat_id, "@test_rank");
    assert.equal(requests[0].body.parse_mode, "HTML");
    assert.equal(requests[0].body.disable_web_page_preview, true);
    assert.equal(requests[0].body.text, sent.post);
    const replyMarkup = requests[0].body.reply_markup as { inline_keyboard: Array<Array<{ text: string; url: string }>> };
    assert.equal(replyMarkup.inline_keyboard[0][0].url, BOT_URL);
    assert.equal(replyMarkup.inline_keyboard[0][1].url, `${SITE_BASE}/`);
  } finally {
    raw.close();
  }
});

test("CLI: site build and leaderboard --dry-run work offline from a SQLite file", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "channelscope-site-"));
  const dbPath = path.join(tempDir, "site.sqlite");
  const outDir = path.join(tempDir, "dist");
  try {
    const raw = createRawDb(dbPath);
    try {
      seedChannel(raw, { username: "cli_alpha", snapshots: growingSnapshots(7, 10_000, 500, 1_000) });
      seedChannel(raw, { username: "cli_beta", snapshots: growingSnapshots(1, 3_000, 0, 400) });
    } finally {
      raw.close();
    }

    const build = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "site", "build.ts"),
        "--sqlite",
        dbPath,
        "--out",
        outDir,
        "--site-base-url",
        SITE_BASE,
        "--bot-url",
        BOT_URL,
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(build.status, 0, build.stderr);
    assert.match(build.stdout, /Channels: 2 \(indexable: 1, noindex: 1\)/);

    const home = await readFile(path.join(outDir, "index.html"), "utf8");
    assert.ok(home.includes("أنشئ Media Kit لقناتك في 30 ثانية"));
    assert.ok(home.includes('href="/c/cli_alpha/"'));
    const alpha = await readFile(path.join(outDir, "c", "cli_alpha", "index.html"), "utf8");
    assert.match(alpha, /<meta name="robots" content="index, follow" \/>/);
    const beta = await readFile(path.join(outDir, "c", "cli_beta", "index.html"), "utf8");
    assert.match(beta, /<meta name="robots" content="noindex, nofollow" \/>/);
    const sitemap = await readFile(path.join(outDir, "sitemap.xml"), "utf8");
    assert.ok(sitemap.includes(`${SITE_BASE}/c/cli_alpha/`));
    assert.equal(sitemap.includes("cli_beta"), false);
    assert.equal(await readFile(path.join(outDir, "robots.txt"), "utf8"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_BASE}/sitemap.xml\n`);

    const cleanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TELEGRAM_BOT_TOKEN: "",
      TELEGRAM_LEADERBOARD_CHAT_ID: "",
      TELEGRAM_API_BASE: "http://127.0.0.1:1",
    };
    const dryRun = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "site", "leaderboard.ts"),
        "--sqlite",
        dbPath,
        "--dry-run",
        "--period",
        "daily",
        "--site-base-url",
        SITE_BASE,
        "--bot-url",
        BOT_URL,
      ],
      { cwd: ROOT, encoding: "utf8", env: cleanEnv },
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /DRY RUN/);
    assert.match(dryRun.stdout, /التقرير اليومي/);
    assert.ok(dryRun.stdout.includes(`href="${BOT_URL}"`));
    assert.ok(dryRun.stdout.includes("cli_alpha"));
    assert.ok(dryRun.stdout.includes("cli_beta"));

    const notDry = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "site", "leaderboard.ts"),
        "--sqlite",
        dbPath,
        "--site-base-url",
        SITE_BASE,
        "--bot-url",
        BOT_URL,
      ],
      { cwd: ROOT, encoding: "utf8", env: cleanEnv },
    );
    assert.equal(notDry.status, 1);
    assert.match(notDry.stderr, /TELEGRAM_BOT_TOKEN is not configured/);

    const badPeriod = spawnSync(
      process.execPath,
      [path.join(ROOT, "site", "leaderboard.ts"), "--sqlite", dbPath, "--dry-run", "--period", "monthly"],
      { cwd: ROOT, encoding: "utf8", env: cleanEnv },
    );
    assert.equal(badPeriod.status, 2);

    const badBaseOut = path.join(tempDir, "never-created");
    const badBuild = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "site", "build.ts"),
        "--sqlite",
        dbPath,
        "--out",
        badBaseOut,
        "--site-base-url",
        "javascript:alert(1)",
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(badBuild.status, 2);
    assert.equal(existsSync(badBaseOut), false, "invalid config must fail before writing output");
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
