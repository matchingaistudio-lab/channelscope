import * as cheerio from "cheerio";

export const CHANNEL_USERNAME_RE = /^[A-Za-z0-9_]{5,32}$/;

export type ParseStatus = "ok" | "empty" | "shape_changed" | "not_public_or_missing";

export interface ParsedPost {
  postId: string | null;
  datetime: string | null;
  viewsRaw: string | null;
  views: number | null;
  textLength: number;
  hasText: boolean;
  hasArabic: boolean;
}

export interface ParseSignals {
  infoNodes: number;
  pageNodes: number;
  messageWrapNodes: number;
  messageNodes: number;
  dataPostNodes: number;
  counterNodes: number;
}

export interface ParsedChannel {
  status: ParseStatus;
  title: string | null;
  subscribersRaw: string | null;
  subscribers: number | null;
  posts: ParsedPost[];
  signals: ParseSignals;
  issue: string | null;
}

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const POST_ID_RE = /^[^/\s]+\/\d+$/;

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeChannelUsername(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:s\/)?([A-Za-z0-9_]{5,32})\/?(?:[?#].*)?$/i,
  );
  const candidate = urlMatch ? urlMatch[1] : trimmed.replace(/^@/, "");
  return CHANNEL_USERNAME_RE.test(candidate) ? candidate : null;
}

/**
 * Converts Telegram compact counters ("1.2K", "12 345", "2.5M") to integers.
 * Counts are display metrics only; monetary amounts must never use Number.
 */
export function parseHumanNumber(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const normalized = raw
    .trim()
    .replace(/[\s\u00a0\u202f]/g, "")
    .replace(/,/g, "");
  if (!normalized) return null;

  const match = normalized.match(/^(\d+(?:\.\d+)?)([KMB])?$/i);
  if (!match) return null;

  const base = Number(match[1]);
  const suffix = match[2]?.toUpperCase();
  const multiplier = suffix === "K" ? 1e3 : suffix === "M" ? 1e6 : suffix === "B" ? 1e9 : 1;
  const value = base * multiplier;
  if (!Number.isFinite(value)) return null;
  return Math.round(value);
}

export function hasArabic(text: string): boolean {
  return ARABIC_RE.test(text);
}

export function parseChannelPage(html: string): ParsedChannel {
  const $ = cheerio.load(html);

  const info = $(".tgme_channel_info");
  const pageNodes = $(".tgme_page");
  const messageWraps = $(".tgme_widget_message_wrap");
  const messageNodes = $(".tgme_widget_message");
  const dataPostNodes = $("[data-post]");
  const counterNodes = $(".tgme_channel_info_counter");

  const signals: ParseSignals = {
    infoNodes: info.length,
    pageNodes: pageNodes.length,
    messageWrapNodes: messageWraps.length,
    messageNodes: messageNodes.length,
    dataPostNodes: dataPostNodes.length,
    counterNodes: counterNodes.length,
  };

  const base = {
    title: null as string | null,
    subscribersRaw: null as string | null,
    subscribers: null as number | null,
    posts: [] as ParsedPost[],
    signals,
  };

  if (info.length === 0) {
    // A normal t.me/<name> profile/contact page means the channel is private,
    // missing, or otherwise has no public preview. Anything else is an unknown
    // page shape and must fail closed.
    if (pageNodes.length > 0) {
      return {
        ...base,
        status: "not_public_or_missing",
        issue: "Telegram returned a profile/contact page, not a public channel preview",
      };
    }
    return {
      ...base,
      status: "shape_changed",
      issue: "Missing .tgme_channel_info and no known profile-page marker",
    };
  }

  const title = cleanText($(".tgme_channel_info_header_title").first().text());
  if (!title) {
    return {
      ...base,
      status: "shape_changed",
      issue: "Channel info exists but title selector .tgme_channel_info_header_title is empty",
    };
  }

  if (counterNodes.length === 0) {
    return {
      ...base,
      status: "shape_changed",
      issue: "Channel info exists but no .tgme_channel_info_counter nodes were found",
    };
  }

  let subscribersRaw: string | null = null;
  let subscribers: number | null = null;
  counterNodes.each((_, el) => {
    const counter = $(el);
    const type = cleanText(counter.find(".counter_type").first().text()).toLowerCase();
    if (!type.startsWith("subscriber")) return;
    const raw = cleanText(counter.find(".counter_value").first().text());
    if (raw) {
      subscribersRaw = raw;
      subscribers = parseHumanNumber(raw);
    }
  });

  // If message-related nodes exist but the wrapper selector matched nothing,
  // the preview markup changed. Do not silently report an empty channel.
  if (messageWraps.length === 0 && (messageNodes.length > 0 || dataPostNodes.length > 0)) {
    return {
      ...base,
      title,
      subscribersRaw,
      subscribers,
      status: "shape_changed",
      issue: "Message nodes or [data-post] exist, but .tgme_widget_message_wrap matched 0 nodes",
    };
  }

  const posts: ParsedPost[] = [];
  messageWraps.each((_, wrapEl) => {
    const wrap = $(wrapEl);
    const holders = wrap.find("[data-post]");
    const holder = holders.length > 0 ? holders.first() : wrap;

    const rawPostId = holder.attr("data-post")?.trim() ?? "";
    const postId = POST_ID_RE.test(rawPostId) ? rawPostId : null;

    const rawDate = wrap.find("time[datetime]").first().attr("datetime")?.trim() ?? "";
    const datetime = rawDate && Number.isFinite(Date.parse(rawDate)) ? rawDate : null;

    const viewsRaw = cleanText(wrap.find(".tgme_widget_message_views").first().text()) || null;

    const textParts: string[] = [];
    wrap.find(".tgme_widget_message_text").each((__, textEl) => {
      const text = cleanText($(textEl).text());
      if (text) textParts.push(text);
    });
    const text = textParts.join("\n");

    posts.push({
      postId,
      datetime,
      viewsRaw,
      views: parseHumanNumber(viewsRaw),
      textLength: text.length,
      hasText: text.length > 0,
      hasArabic: hasArabic(text),
    });
  });

  if (posts.length > 0 && posts.every((post) => post.postId === null)) {
    return {
      ...base,
      title,
      subscribersRaw,
      subscribers,
      status: "shape_changed",
      issue: "Posts were found but none had a valid [data-post] identifier",
    };
  }

  return {
    status: posts.length === 0 ? "empty" : "ok",
    title,
    subscribersRaw,
    subscribers,
    posts,
    signals,
    issue: null,
  };
}
