import assert from "node:assert/strict";
import test from "node:test";
import { evaluateGate, type ChannelOutcome } from "./gate.ts";
import {
  hasArabic,
  normalizeChannelUsername,
  parseChannelPage,
  parseHumanNumber,
  type ParsedChannel,
} from "./parse.ts";

function channelInfo(options: { title?: string | null; subscribers?: string } = {}): string {
  const title = options.title === undefined ? "أخبار الكريبتو" : options.title;
  const subscribers = options.subscribers ?? "12.4K";
  return `
    <div class="tgme_channel_info">
      ${
        title === null
          ? ""
          : `<div class="tgme_channel_info_header"><div class="tgme_channel_info_header_title"><span dir="auto">${title}</span></div></div>`
      }
      <div class="tgme_channel_info_counters">
        <div class="tgme_channel_info_counter"><span class="counter_value">${subscribers}</span> <span class="counter_type">subscribers</span></div>
        <div class="tgme_channel_info_counter"><span class="counter_value">42</span> <span class="counter_type">photos</span></div>
      </div>
    </div>`;
}

function message(options: {
  post?: string;
  datetime?: string | null;
  views?: string | null;
  text?: string;
}): string {
  const post = options.post ?? "testchan/101";
  const datetime = options.datetime === undefined ? "2026-12-15T10:00:00+00:00" : options.datetime;
  const views = options.views === undefined ? "1.2K" : options.views;
  const text = options.text ?? "ارتفاع البيتكوين اليوم";
  return `
    <div class="tgme_widget_message_wrap">
      <div class="tgme_widget_message" data-post="${post}">
        ${text ? `<div class="tgme_widget_message_text">${text}</div>` : ""}
        <div class="tgme_widget_message_footer">
          ${views === null ? "" : `<span class="tgme_widget_message_views">${views}</span>`}
          ${datetime === null ? "" : `<a class="tgme_widget_message_date"><time datetime="${datetime}">10:00</time></a>`}
        </div>
      </div>
    </div>`;
}

function page(options: { info?: string; messages?: string } = {}): string {
  return `<!doctype html><html><head><title>Telegram</title></head><body>
    <main class="tgme_main">
      ${options.info === undefined ? channelInfo() : options.info}
      <section class="tgme_channel_history">${options.messages ?? ""}</section>
    </main>
  </body></html>`;
}

function outcome(username: string, parsed: ParsedChannel): ChannelOutcome {
  return {
    username,
    url: `https://t.me/s/${username}`,
    status: parsed.status,
    httpStatus: 200,
    attempts: 1,
    durationMs: 10,
    error: parsed.issue,
    title: parsed.title,
    subscribersRaw: parsed.subscribersRaw,
    subscribers: parsed.subscribers,
    posts: parsed.posts,
    signals: parsed.signals,
  };
}

test("parseHumanNumber parses compact and spaced counts", () => {
  assert.equal(parseHumanNumber("884"), 884);
  assert.equal(parseHumanNumber("1.2K"), 1200);
  assert.equal(parseHumanNumber("2.5M"), 2_500_000);
  assert.equal(parseHumanNumber("1.1B"), 1_100_000_000);
  assert.equal(parseHumanNumber("12 345"), 12_345);
  assert.equal(parseHumanNumber("1,234"), 1234);
  assert.equal(parseHumanNumber("1.57K subscribers"), null);
  assert.equal(parseHumanNumber(""), null);
  assert.equal(parseHumanNumber(null), null);
});

test("normalizeChannelUsername accepts usernames, @handles and t.me URLs", () => {
  assert.equal(normalizeChannelUsername("cointelegraph_arabic"), "cointelegraph_arabic");
  assert.equal(normalizeChannelUsername("@AlArabiya"), "AlArabiya");
  assert.equal(normalizeChannelUsername("https://t.me/s/kucoin_arabic"), "kucoin_arabic");
  assert.equal(normalizeChannelUsername("t.me/coinmena?before=10"), "coinmena");
  assert.equal(normalizeChannelUsername("https://t.me/joinchat/abcdef"), null);
  assert.equal(normalizeChannelUsername("bad-name!"), null);
  assert.equal(normalizeChannelUsername(""), null);
});

test("parseChannelPage extracts title, subscribers, posts and view counters", () => {
  const html = page({
    messages: [
      message({ post: "testchan/101", views: "1.2K", text: "ارتفاع البيتكوين اليوم" }),
      message({ post: "testchan/102", views: "884", text: "Bitcoin volume update" }),
    ].join(""),
  });
  const parsed = parseChannelPage(html);

  assert.equal(parsed.status, "ok");
  assert.equal(parsed.issue, null);
  assert.equal(parsed.title, "أخبار الكريبتو");
  assert.equal(parsed.subscribersRaw, "12.4K");
  assert.equal(parsed.subscribers, 12_400);
  assert.equal(parsed.posts.length, 2);
  assert.deepEqual(parsed.posts[0], {
    postId: "testchan/101",
    datetime: "2026-12-15T10:00:00+00:00",
    viewsRaw: "1.2K",
    views: 1200,
    textLength: "ارتفاع البيتكوين اليوم".length,
    hasText: true,
    hasArabic: true,
  });
  assert.equal(parsed.posts[1]?.postId, "testchan/102");
  assert.equal(parsed.posts[1]?.views, 884);
  assert.equal(parsed.posts[1]?.hasArabic, false);
  assert.equal(hasArabic("Bitcoin volume update"), false);
  assert.equal(parsed.signals.messageWrapNodes, 2);
  assert.equal(parsed.signals.dataPostNodes, 2);
});

test("media-only posts without text or views are parsed but lower coverage", () => {
  const html = page({
    messages: message({ views: null, text: "" }),
  });
  const parsed = parseChannelPage(html);

  assert.equal(parsed.status, "ok");
  assert.equal(parsed.posts.length, 1);
  assert.equal(parsed.posts[0]?.hasText, false);
  assert.equal(parsed.posts[0]?.views, null);
  assert.equal(parsed.posts[0]?.postId, "testchan/101");
});

test("Fail-Closed: unknown markup is reported as shape_changed", () => {
  const html = `<html><body><main><article data-new-post="testchan/1">text</article></main></body></html>`;
  const parsed = parseChannelPage(html);

  assert.equal(parsed.status, "shape_changed");
  assert.match(parsed.issue ?? "", /Missing \.tgme_channel_info/);
  assert.equal(parsed.posts.length, 0);
});

test("Fail-Closed: message nodes without the expected wrapper selector are shape_changed", () => {
  const html = page({
    messages: `<div data-post="testchan/1"><div class="tgme_widget_message_text">مرحبا</div><span class="tgme_widget_message_views">5</span></div>`,
  });
  const parsed = parseChannelPage(html);

  assert.equal(parsed.status, "shape_changed");
  assert.match(parsed.issue ?? "", /\.tgme_widget_message_wrap matched 0 nodes/);
});

test("Fail-Closed: missing title or counters is shape_changed", () => {
  const noTitle = parseChannelPage(page({ info: channelInfo({ title: null }) }));
  assert.equal(noTitle.status, "shape_changed");
  assert.match(noTitle.issue ?? "", /title selector/);

  const noCounters = parseChannelPage(
    page({ info: `<div class="tgme_channel_info"><div class="tgme_channel_info_header_title">Title</div></div>` }),
  );
  assert.equal(noCounters.status, "shape_changed");
  assert.match(noCounters.issue ?? "", /no \.tgme_channel_info_counter nodes/);
});

test("Profile/contact page is not_public_or_missing, not a structure break", () => {
  const html = `<html><body><div class="tgme_page"><div class="tgme_page_title">Some Channel</div><div class="tgme_page_extra">1 234 subscribers</div></div></body></html>`;
  const parsed = parseChannelPage(html);

  assert.equal(parsed.status, "not_public_or_missing");
  assert.equal(parsed.posts.length, 0);
});

test("Public channel with no visible posts is empty, not shape_changed", () => {
  const parsed = parseChannelPage(page({ messages: "" }));
  assert.equal(parsed.status, "empty");
  assert.equal(parsed.title, "أخبار الكريبتو");
  assert.equal(parsed.subscribers, 12_400);
  assert.equal(parsed.posts.length, 0);
});

test("Gate passes when success, structure and field coverage satisfy thresholds", () => {
  const valid1 = outcome(
    "one",
    parseChannelPage(
      page({
        messages: message({ post: "one/1" }) + message({ post: "one/2", views: "2.5K" }),
      }),
    ),
  );
  const valid2 = outcome("two", parseChannelPage(page({ messages: "" })));
  const summary = evaluateGate([valid1, valid2], { minSuccessRate: 0.9, minCoverage: 0.95 });

  assert.equal(summary.verdict, "PASS");
  assert.equal(summary.validChannels, 2);
  assert.equal(summary.emptyChannels, 1);
  assert.equal(summary.totalPosts, 2);
  assert.equal(summary.successRate, 1);
  assert.deepEqual(summary.reasons, []);
});

test("Fail-Closed: any structure mismatch fails the gate even if coverage is otherwise enough", () => {
  const valid1 = outcome("one", parseChannelPage(page({ messages: message({ post: "one/1" }) })));
  const valid2 = outcome("two", parseChannelPage(page({ messages: message({ post: "two/1" }) })));
  const changed = outcome("changed", parseChannelPage(`<html><body><article>new layout</article></body></html>`));
  const summary = evaluateGate([valid1, valid2, changed], { minSuccessRate: 0.5, minCoverage: 0.5 });

  assert.equal(summary.structureMismatches, 1);
  assert.equal(summary.verdict, "FAIL");
  assert.ok(summary.reasons.some((reason) => reason.includes("structure mismatch")));
});

test("Fail-Closed: missing view counts fail post-views coverage", () => {
  const valid = outcome(
    "one",
    parseChannelPage(
      page({
        messages: message({ post: "one/1", views: "100" }) + message({ post: "one/2", views: null }),
      }),
    ),
  );
  const summary = evaluateGate([valid], { minSuccessRate: 0.9, minCoverage: 0.95 });

  assert.equal(summary.coverage.postViews.covered, 1);
  assert.equal(summary.coverage.postViews.total, 2);
  assert.equal(summary.verdict, "FAIL");
  assert.ok(summary.reasons.some((reason) => reason.includes("post views coverage")));
});

test("Fail-Closed: too many non-public channels fail the success-rate gate", () => {
  const valid = outcome("one", parseChannelPage(page({ messages: message({ post: "one/1" }) })));
  const missing = outcome(
    "missing",
    parseChannelPage(`<html><body><div class="tgme_page"><div class="tgme_page_title">X</div></div></body></html>`),
  );
  const summary = evaluateGate([valid, missing], { minSuccessRate: 0.9, minCoverage: 0.95 });

  assert.equal(summary.validChannels, 1);
  assert.equal(summary.notPublicOrMissing, 1);
  assert.equal(summary.structureMismatches, 0);
  assert.equal(summary.successRate, 0.5);
  assert.equal(summary.verdict, "FAIL");
  assert.ok(summary.reasons.some((reason) => reason.includes("success rate")));
});
