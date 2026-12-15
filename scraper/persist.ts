import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runWrangler, WRANGLER_CONFIG } from "../scripts/wrangler.ts";
import { CliError, loadChannels } from "./channels.ts";
import { compact, describeError, fetchChannelOutcome, sleep } from "./fetcher.ts";
import { evaluateGate, type ChannelOutcome, type GateReport, type GateThresholds } from "./gate.ts";

const DEFAULT_CHANNELS_FILE = path.join(import.meta.dirname, "channels.json");
const DEFAULT_DB_NAME = "channelscope-db";

interface PersistRunOptions {
  channels: string[];
  sourceLabel: string;
  timeoutMs: number;
  delayMs: number;
  thresholds: GateThresholds;
  dbName: string;
  remote: boolean;
  sqlOutPath: string | null;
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

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlTextOrNull(value: string | null): string {
  return value === null ? "NULL" : sqlString(value);
}

function sqlIntOrNull(value: number | null): string {
  if (value === null) return "NULL";
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Refusing to serialize unsafe non-negative integer: ${String(value)}`);
  }
  return String(value);
}

function telegramMessageId(postId: string): number | null {
  const match = postId.match(/^[^/]+\/(\d+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export interface PersistSqlResult {
  sql: string;
  channelCount: number;
  snapshotCount: number;
  postCount: number;
}

/**
 * Generates idempotent SQL for a PASSED data-gate report.
 * Never called for a FAIL verdict: Fail-Closed means no partial/fresh-looking writes.
 */
export function buildPersistSql(report: GateReport, runId: string): PersistSqlResult {
  if (report.summary.verdict !== "PASS") {
    throw new Error("Refusing to build persistence SQL for a FAILED data-gate report (Fail-Closed).");
  }

  const capturedAt = report.generatedAt;
  const escapedRunId = sqlString(runId);
  const escapedCapturedAt = sqlString(capturedAt);

  const statements: string[] = [
    `-- ChannelScope scraper persistence run ${runId} (generated ${capturedAt})`,
    `-- Only valid public previews from a PASSED data gate are written.`,
  ];

  let snapshotCount = 0;
  let postCount = 0;

  for (const channel of report.channels) {
    if (channel.status !== "ok" && channel.status !== "empty") continue;

    const username = channel.username.toLowerCase();
    const usernameSql = sqlString(username);
    const title = channel.title ?? username;
    const titleSql = sqlString(title);
    const viewsCovered = channel.posts.filter((post) => post.views !== null).length;

    statements.push("");
    statements.push(`-- Channel @${username} (${channel.posts.length} post(s))`);
    statements.push(
      `INSERT INTO channels (username, title, updated_at) VALUES (${usernameSql}, ${titleSql}, ${escapedCapturedAt}) ` +
        `ON CONFLICT(username) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at;`,
    );
    statements.push(
      `INSERT INTO snapshots (channel_id, run_id, captured_at, source, title, subscribers, subscribers_raw, posts_count, views_covered, gate_verdict) ` +
        `VALUES ((SELECT id FROM channels WHERE username = ${usernameSql}), ${escapedRunId}, ${escapedCapturedAt}, 't.me/s', ${titleSql}, ` +
        `${sqlIntOrNull(channel.subscribers)}, ${sqlTextOrNull(channel.subscribersRaw)}, ${sqlIntOrNull(channel.posts.length)}, ` +
        `${sqlIntOrNull(viewsCovered)}, 'PASS') ` +
        `ON CONFLICT(run_id, channel_id) DO NOTHING;`,
    );
    snapshotCount += 1;

    for (const post of channel.posts) {
      if (post.postId === null) continue; // Valid parser statuses always provide postId, defensive only.
      const postIdSql = sqlString(post.postId);
      const snapshotIdExpr =
        `(SELECT id FROM snapshots WHERE run_id = ${escapedRunId} AND ` +
        `channel_id = (SELECT id FROM channels WHERE username = ${usernameSql}))`;
      const channelIdExpr = `(SELECT id FROM channels WHERE username = ${usernameSql})`;

      statements.push(
        `INSERT INTO posts (snapshot_id, channel_id, post_id, telegram_message_id, posted_at, views, views_raw, text_length, has_text, has_arabic) ` +
          `VALUES (${snapshotIdExpr}, ${channelIdExpr}, ${postIdSql}, ${sqlIntOrNull(telegramMessageId(post.postId))}, ` +
          `${sqlTextOrNull(post.datetime)}, ${sqlIntOrNull(post.views)}, ${sqlTextOrNull(post.viewsRaw)}, ` +
          `${sqlIntOrNull(post.textLength)}, ${post.hasText ? 1 : 0}, ${post.hasArabic ? 1 : 0}) ` +
          `ON CONFLICT(snapshot_id, post_id) DO NOTHING;`,
      );
      postCount += 1;
    }
  }

  return {
    sql: `${statements.join("\n")}\n`,
    channelCount: snapshotCount,
    snapshotCount,
    postCount,
  };
}

function printHelp(): void {
  console.log(`ChannelScope — Data Gate → D1 persistence (via Wrangler)

Usage:
  node scraper/persist.ts [options] [channel ...]

Runs the same Fail-Closed data gate as "npm run gate:data". Only when the gate
PASSES does it generate SQL and apply it to D1 with:
  wrangler d1 execute <db> --local --file=<generated.sql> -c worker/wrangler.toml
Use --remote (with CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID) in GitHub Actions.

Apply the schema once first:  npm run db:migrate:local

Options:
  --channels-file <path>  JSON array of usernames or { "channels": [...] }
                          (default: scraper/channels.json)
  --limit <n>             Test only the first n channels
  --timeout-ms <ms>       Per-request timeout (default: 20000)
  --delay-ms <ms>         Delay between channels (default: 400)
  --min-success <0..1>    Minimum valid-previews ratio (default: 0.9)
  --min-coverage <0..1>   Minimum required-field coverage (default: 0.95)
  --db <name>             D1 database name/binding (default: channelscope-db)
  --remote                Write to remote D1 instead of local D1
  --sql-out <path>        Keep the generated SQL file at this path
  -h, --help              Show this help

Exit codes: 0 = PASS and persisted, 1 = gate FAIL (nothing written) or runtime error, 2 = invalid arguments.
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
        db: { type: "string" },
        remote: { type: "boolean" },
        "sql-out": { type: "string" },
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

  let tempDir: string | null = null;

  try {
    const timeoutMs = parseIntegerOption(values["timeout-ms"], 20_000, "timeout-ms", 1000, 120_000);
    const delayMs = parseIntegerOption(values["delay-ms"], 400, "delay-ms", 0, 10_000);
    const limit = values.limit === undefined ? null : parseIntegerOption(values.limit, 0, "limit", 1, 100);
    const thresholds: GateThresholds = {
      minSuccessRate: parseRateOption(values["min-success"], 0.9, "min-success"),
      minCoverage: parseRateOption(values["min-coverage"], 0.95, "min-coverage"),
    };
    const dbName = (values.db ?? DEFAULT_DB_NAME).trim() || DEFAULT_DB_NAME;
    const channelsFile = values["channels-file"]
      ? path.resolve(process.cwd(), values["channels-file"])
      : DEFAULT_CHANNELS_FILE;
    const sqlOutPath = values["sql-out"] ? path.resolve(process.cwd(), values["sql-out"]) : null;

    const { channels, sourceLabel } = await loadChannels(positionals, channelsFile, limit);
    const options: PersistRunOptions = {
      channels,
      sourceLabel,
      timeoutMs,
      delayMs,
      thresholds,
      dbName,
      remote: values.remote === true,
      sqlOutPath,
    };

    process.stderr.write(
      `Data gate + D1 persist: testing ${options.channels.length} channel(s) from ${options.sourceLabel} (sequential, ${options.delayMs} ms delay)\n`,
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

    const summary = evaluateGate(outcomes, options.thresholds);
    const report: GateReport = {
      generatedAt: new Date().toISOString(),
      thresholds: options.thresholds,
      summary,
      channels: outcomes,
    };

    const targetD1 = options.remote ? "remote D1" : "local D1";
    console.log(`ChannelScope — Data Gate → ${targetD1}`);
    console.log(`Generated (UTC): ${report.generatedAt}`);
    console.log(
      `Valid public previews: ${summary.validChannels}/${summary.totalChannels} (${pct(summary.successRate)}); ` +
        `structure mismatches: ${summary.structureMismatches}; posts parsed: ${summary.totalPosts}`,
    );
    console.log(
      `Coverage: title ${pct(summary.coverage.title.rate)}, subscribers ${pct(summary.coverage.subscribers.rate)}, ` +
        `post id ${pct(summary.coverage.postId.rate)}, datetime ${pct(summary.coverage.postDatetime.rate)}, ` +
        `views ${pct(summary.coverage.postViews.rate)}`,
    );

    if (summary.verdict !== "PASS") {
      console.log("VERDICT: FAIL (Fail-Closed) — nothing was written to the database.");
      for (const reason of summary.reasons) console.log(`  - ${reason}`);
      return 1;
    }

    const runId = `run-${report.generatedAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const generated = buildPersistSql(report, runId);

    let sqlPath: string;
    if (options.sqlOutPath) {
      await mkdir(path.dirname(options.sqlOutPath), { recursive: true });
      await writeFile(options.sqlOutPath, generated.sql, "utf8");
      sqlPath = options.sqlOutPath;
    } else {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "channelscope-d1-"));
      sqlPath = path.join(tempDir, "persist.sql");
      await writeFile(sqlPath, generated.sql, "utf8");
    }

    console.log(
      `Gate PASSED. Applying ${generated.channelCount} snapshot(s) and ${generated.postCount} post(s) to ${targetD1} "${options.dbName}" via Wrangler...`,
    );

    const modeArgs = options.remote ? ["--remote", "--yes"] : ["--local"];
    const wrangler = runWrangler(
      ["d1", "execute", options.dbName, ...modeArgs, "--file", sqlPath, "-c", WRANGLER_CONFIG],
      { stdio: "pipe" },
    );

    if (wrangler.status !== 0) {
      console.error("Wrangler failed to apply the generated SQL:");
      const details = `${wrangler.stderr}\n${wrangler.stdout}`.trim();
      if (details) console.error(details);
      if (/no such table/i.test(details)) {
        console.error("Hint: apply the schema first with: npm run db:migrate:local");
      }
      return 1;
    }

    console.log(`Persisted successfully to ${targetD1} (run_id: ${runId}).`);
    if (options.sqlOutPath) console.log(`SQL file kept at: ${options.sqlOutPath}`);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`Persist error: ${error.message}`);
    } else {
      console.error("Persist FAILED:", compact(describeError(error), 500));
    }
    return 1;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("Persist fatal error:", error);
    process.exitCode = 1;
  });
