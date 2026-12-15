import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { CliError, loadChannels } from "./channels.ts";
import { compact, describeError, fetchChannelOutcome, sleep } from "./fetcher.ts";
import {
  evaluateGate,
  type ChannelOutcome,
  type FieldCoverage,
  type GateReport,
  type GateSummary,
  type GateThresholds,
} from "./gate.ts";

const DEFAULT_CHANNELS_FILE = path.join(import.meta.dirname, "channels.json");

interface RunOptions {
  channels: string[];
  sourceLabel: string;
  timeoutMs: number;
  delayMs: number;
  thresholds: GateThresholds;
  outPath: string | null;
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function parseIntegerOption(raw: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new CliError(`--${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliError(`--${name} must be between ${min} and ${max}`);
  }
  return value;
}

function parseRateOption(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new CliError(`--${name} must be a number between 0 and 1 (e.g. 0.9 for 90%)`);
  }
  return value;
}

function coverageLine(label: string, coverage: FieldCoverage, minCoverage: number): string {
  const passed = coverage.total > 0 && coverage.rate >= minCoverage;
  const counts = `${coverage.covered}/${coverage.total}`.padStart(9);
  const rate = pct(coverage.rate).padStart(7);
  return `  ${label.padEnd(20)} ${counts}  ${rate}  ${passed ? "PASS" : "FAIL"}`;
}

function formatReport(report: GateReport): string {
  const { summary, channels, thresholds } = report;
  const lines: string[] = [];

  lines.push("ChannelScope — Data Gate Health Report (Day 1)");
  lines.push(`Generated (UTC): ${report.generatedAt}`);
  lines.push("");
  lines.push(`Channels tested:       ${summary.totalChannels}`);
  lines.push(`Valid public previews: ${summary.validChannels}/${summary.totalChannels} (${pct(summary.successRate)})  [gate >= ${pct(thresholds.minSuccessRate)}]`);
  lines.push(`HTTP/fetch errors:     ${summary.httpOrFetchErrors}`);
  lines.push(`Not public/missing:    ${summary.notPublicOrMissing}`);
  lines.push(`Structure mismatches:  ${summary.structureMismatches}  [must be 0 — Fail-Closed]`);
  lines.push(`Empty channels:        ${summary.emptyChannels}`);
  lines.push(`Posts parsed:          ${summary.totalPosts}`);
  lines.push("");
  lines.push(`Required field coverage [gate >= ${pct(thresholds.minCoverage)}]:`);
  lines.push(coverageLine("channel title", summary.coverage.title, thresholds.minCoverage));
  lines.push(coverageLine("subscriber count", summary.coverage.subscribers, thresholds.minCoverage));
  lines.push(coverageLine("post id", summary.coverage.postId, thresholds.minCoverage));
  lines.push(coverageLine("post datetime", summary.coverage.postDatetime, thresholds.minCoverage));
  lines.push(coverageLine("post views", summary.coverage.postViews, thresholds.minCoverage));
  lines.push("");
  lines.push("Informational (not part of the gate):");
  lines.push(`  posts with text:        ${summary.informational.textPosts}/${summary.totalPosts}`);
  lines.push(`  posts with Arabic text: ${summary.informational.arabicPosts}/${summary.totalPosts}`);
  lines.push(`  channels with Arabic:   ${summary.informational.channelsWithArabicText}/${summary.validChannels}`);
  lines.push(`  avg posts / channel:    ${summary.informational.avgPostsPerValidChannel.toFixed(1)}`);
  lines.push("");
  lines.push("Per-channel results:");

  const nameWidth = Math.max(7, ...channels.map((channel) => channel.username.length));
  lines.push(
    `  ${"CHANNEL".padEnd(nameWidth)}  ${"STATUS".padEnd(21)}  ${"SUBS".padStart(7)}  ${"POSTS".padStart(5)}  ${"VIEWS".padStart(7)}  ${"TEXT".padStart(7)}  ${"ARABIC".padStart(7)}`,
  );
  lines.push(
    `  ${"-".repeat(nameWidth)}  ${"-".repeat(21)}  ${"-".repeat(7)}  ${"-".repeat(5)}  ${"-".repeat(7)}  ${"-".repeat(7)}  ${"-".repeat(7)}`,
  );

  for (const channel of channels) {
    const valid = channel.status === "ok" || channel.status === "empty";
    const posts = channel.posts.length;
    const views = channel.posts.filter((post) => post.views !== null).length;
    const textPosts = channel.posts.filter((post) => post.hasText).length;
    const arabicPosts = channel.posts.filter((post) => post.hasArabic).length;
    const subs = valid ? (channel.subscribersRaw ?? "-") : "-";
    const cols = [
      `  ${channel.username.padEnd(nameWidth)}`,
      `  ${channel.status.padEnd(21)}`,
      `  ${subs.padStart(7)}`,
      `  ${(valid ? String(posts) : "-").padStart(5)}`,
      `  ${(valid ? `${views}/${posts}` : "-").padStart(7)}`,
      `  ${(valid ? `${textPosts}/${posts}` : "-").padStart(7)}`,
      `  ${(valid ? `${arabicPosts}/${posts}` : "-").padStart(7)}`,
    ];
    lines.push(cols.join(""));
    if (channel.error) {
      lines.push(`      note: ${compact(channel.error, 180)}`);
    }
  }

  lines.push("");
  if (summary.verdict === "PASS") {
    lines.push("VERDICT: PASS — data source structure and field coverage are within gates.");
  } else {
    lines.push("VERDICT: FAIL (Fail-Closed) — do not publish or persist metrics from this run.");
    for (const reason of summary.reasons) lines.push(`  - ${reason}`);
  }

  return lines.join("\n");
}

function printHelp(): void {
  console.log(`ChannelScope Data Gate (Day 1)

Usage:
  node scraper/health.ts [options] [channel ...]

Options:
  --channels-file <path>  JSON array of usernames or { "channels": [...] }
                          (default: scraper/channels.json)
  --limit <n>             Test only the first n channels
  --timeout-ms <ms>       Per-request timeout (default: 20000)
  --delay-ms <ms>         Delay between channels (default: 400)
  --min-success <0..1>    Minimum valid-previews ratio (default: 0.9)
  --min-coverage <0..1>   Minimum required-field coverage (default: 0.95)
  --out <path>            Also write the JSON report to this path
  -h, --help              Show this help

Exit codes: 0 = PASS, 1 = FAIL (Fail-Closed) or runtime error, 2 = invalid arguments.

Security: this script only performs public HTTP GET requests to t.me/s/<channel>.
It does not store message text, does not use proxies, and does not require any secret.
`);
}

async function main(): Promise<number> {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        "channels-file": { type: "string" },
        limit: { type: "string" },
        "timeout-ms": { type: "string" },
        "delay-ms": { type: "string" },
        "min-success": { type: "string" },
        "min-coverage": { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    console.error(`Argument error: ${describeError(error)}`);
    console.error("Run with --help for usage.");
    return 2;
  }

  const { values, positionals } = parsedArgs;
  if (values.help) {
    printHelp();
    return 0;
  }

  try {
    const timeoutMs = parseIntegerOption(values["timeout-ms"], 20_000, "timeout-ms", 1000, 120_000);
    const delayMs = parseIntegerOption(values["delay-ms"], 400, "delay-ms", 0, 10_000);
    const limitRaw = values.limit;
    const limit = limitRaw === undefined ? null : parseIntegerOption(limitRaw, 0, "limit", 1, 100);
    const thresholds: GateThresholds = {
      minSuccessRate: parseRateOption(values["min-success"], 0.9, "min-success"),
      minCoverage: parseRateOption(values["min-coverage"], 0.95, "min-coverage"),
    };
    const channelsFile = values["channels-file"]
      ? path.resolve(process.cwd(), values["channels-file"])
      : DEFAULT_CHANNELS_FILE;
    const outPath = values.out ? path.resolve(process.cwd(), values.out) : null;

    const { channels, sourceLabel } = await loadChannels(positionals, channelsFile, limit);

    const options: RunOptions = {
      channels,
      sourceLabel,
      timeoutMs,
      delayMs,
      thresholds,
      outPath,
    };

    process.stderr.write(
      `Data gate: testing ${options.channels.length} channel(s) from ${options.sourceLabel} (sequential, ${options.delayMs} ms delay)\n`,
    );

    const outcomes: ChannelOutcome[] = [];
    for (let index = 0; index < options.channels.length; index += 1) {
      const username = options.channels[index];
      const outcome = await fetchChannelOutcome(username, options.timeoutMs);
      outcomes.push(outcome);
      const valid = outcome.status === "ok" || outcome.status === "empty";
      const postInfo = valid ? `, ${outcome.posts.length} posts` : "";
      process.stderr.write(
        `[${String(index + 1).padStart(2, " ")}/${options.channels.length}] ${username}: ${outcome.status}${postInfo} (${outcome.durationMs} ms)\n`,
      );
      if (index < options.channels.length - 1 && options.delayMs > 0) await sleep(options.delayMs);
    }

    const summary: GateSummary = evaluateGate(outcomes, options.thresholds);
    const report: GateReport = {
      generatedAt: new Date().toISOString(),
      thresholds: options.thresholds,
      summary,
      channels: outcomes,
    };

    console.log(formatReport(report));

    if (outPath) {
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`\nJSON report written to: ${outPath}`);
    }

    return summary.verdict === "PASS" ? 0 : 1;
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`Data gate error: ${error.message}`);
    } else {
      console.error("Data gate fatal error:", error);
    }
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("Data gate fatal error:", error);
    process.exitCode = 1;
  });
