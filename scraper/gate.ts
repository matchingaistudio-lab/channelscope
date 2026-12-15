import type { ParsedChannel, ParseStatus } from "./parse.ts";

export type OutcomeStatus = ParseStatus | "http_error" | "fetch_error";

export interface ChannelOutcome {
  username: string;
  url: string;
  status: OutcomeStatus;
  httpStatus: number | null;
  attempts: number;
  durationMs: number;
  error: string | null;
  title: string | null;
  subscribersRaw: string | null;
  subscribers: number | null;
  posts: ParsedChannel["posts"];
  signals: ParsedChannel["signals"];
}

export interface GateThresholds {
  minSuccessRate: number;
  minCoverage: number;
}

export interface FieldCoverage {
  covered: number;
  total: number;
  rate: number;
}

export interface GateSummary {
  totalChannels: number;
  validChannels: number;
  failedChannels: number;
  httpOrFetchErrors: number;
  notPublicOrMissing: number;
  structureMismatches: number;
  emptyChannels: number;
  successRate: number;
  totalPosts: number;
  coverage: {
    title: FieldCoverage;
    subscribers: FieldCoverage;
    postId: FieldCoverage;
    postDatetime: FieldCoverage;
    postViews: FieldCoverage;
  };
  informational: {
    textPosts: number;
    arabicPosts: number;
    channelsWithArabicText: number;
    avgPostsPerValidChannel: number;
  };
  verdict: "PASS" | "FAIL";
  reasons: string[];
}

export interface GateReport {
  generatedAt: string;
  thresholds: GateThresholds;
  summary: GateSummary;
  channels: ChannelOutcome[];
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function coverage(covered: number, total: number): FieldCoverage {
  return {
    covered,
    total,
    rate: total === 0 ? 0 : covered / total,
  };
}

export function evaluateGate(channels: ChannelOutcome[], thresholds: GateThresholds): GateSummary {
  const totalChannels = channels.length;
  const valid = channels.filter((channel) => channel.status === "ok" || channel.status === "empty");
  const shapeChanged = channels.filter((channel) => channel.status === "shape_changed");
  const notPublic = channels.filter((channel) => channel.status === "not_public_or_missing");
  const fetchErrors = channels.filter(
    (channel) => channel.status === "http_error" || channel.status === "fetch_error",
  );
  const emptyChannels = valid.filter((channel) => channel.status === "empty");

  const validChannels = valid.length;
  const successRate = totalChannels === 0 ? 0 : validChannels / totalChannels;
  const allPosts = valid.flatMap((channel) => channel.posts);
  const totalPosts = allPosts.length;

  const cov = {
    title: coverage(valid.filter((channel) => Boolean(channel.title)).length, validChannels),
    subscribers: coverage(valid.filter((channel) => channel.subscribers !== null).length, validChannels),
    postId: coverage(allPosts.filter((post) => post.postId !== null).length, totalPosts),
    postDatetime: coverage(allPosts.filter((post) => post.datetime !== null).length, totalPosts),
    postViews: coverage(allPosts.filter((post) => post.views !== null).length, totalPosts),
  };

  const textPosts = allPosts.filter((post) => post.hasText).length;
  const arabicPosts = allPosts.filter((post) => post.hasArabic).length;
  const channelsWithArabicText = valid.filter((channel) => channel.posts.some((post) => post.hasArabic)).length;

  const reasons: string[] = [];

  if (totalChannels === 0) reasons.push("no channels were tested");
  if (validChannels === 0) reasons.push("no valid public channel previews were parsed");
  if (shapeChanged.length > 0) {
    reasons.push(
      `structure mismatch (Fail-Closed) in ${shapeChanged.length} channel(s): ${shapeChanged
        .map((channel) => channel.username)
        .join(", ")}`,
    );
  }
  if (successRate < thresholds.minSuccessRate) {
    reasons.push(
      `success rate ${pct(successRate)} (${validChannels}/${totalChannels}) is below threshold ${pct(
        thresholds.minSuccessRate,
      )}`,
    );
  }
  if (totalPosts === 0) {
    reasons.push("no posts were parsed from valid channels");
  }

  const requiredFields: Array<[string, FieldCoverage]> = [
    ["channel title", cov.title],
    ["subscriber count", cov.subscribers],
    ["post id", cov.postId],
    ["post datetime", cov.postDatetime],
    ["post views", cov.postViews],
  ];
  for (const [label, fieldCoverage] of requiredFields) {
    if (fieldCoverage.total === 0 || fieldCoverage.rate < thresholds.minCoverage) {
      reasons.push(
        `${label} coverage ${pct(fieldCoverage.rate)} (${fieldCoverage.covered}/${fieldCoverage.total}) is below threshold ${pct(
          thresholds.minCoverage,
        )}`,
      );
    }
  }

  return {
    totalChannels,
    validChannels,
    failedChannels: totalChannels - validChannels,
    httpOrFetchErrors: fetchErrors.length,
    notPublicOrMissing: notPublic.length,
    structureMismatches: shapeChanged.length,
    emptyChannels: emptyChannels.length,
    successRate,
    totalPosts,
    coverage: cov,
    informational: {
      textPosts,
      arabicPosts,
      channelsWithArabicText,
      avgPostsPerValidChannel: validChannels === 0 ? 0 : totalPosts / validChannels,
    },
    verdict: reasons.length === 0 ? "PASS" : "FAIL",
    reasons,
  };
}
