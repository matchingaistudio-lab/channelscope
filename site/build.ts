import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { loadSiteDataForCli } from "./loader.ts";
import { resolveBaseUrl, resolveBotUrl } from "./model.ts";
import { generateSiteFiles } from "./render.ts";

/**
 * ChannelScope static site generator CLI (Day 5).
 *
 * Reads channels/snapshots from D1 (Wrangler local/remote or --sqlite) and writes
 * Arabic RTL HTML + sitemap.xml + robots.txt ready for Cloudflare Pages.
 * Fail-Closed: all pages are rendered in memory first; existing output is replaced
 * only after a complete successful render.
 */

const DEFAULT_DB_NAME = "channelscope-db";
const DEFAULT_OUT_DIR = path.join("site", "dist");

export class BuildArgumentError extends Error {}

export interface BuildCliOptions {
  outDir: string;
  dbName: string;
  remote: boolean;
  sqlitePath: string | null;
  baseUrl: string;
  botUrl: string;
}

function safeRelativePath(relative: string): string {
  const normalized = relative.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.includes("..") || normalized.includes("\0")) {
    throw new Error(`Refusing unsafe output path: ${relative}`);
  }
  return normalized;
}

export async function writeSiteFiles(outDir: string, files: Map<string, string>): Promise<void> {
  const parent = path.dirname(outDir);
  await mkdir(parent, { recursive: true });
  const stagingDir = await mkdtemp(path.join(parent, `.${path.basename(outDir)}-tmp-`));
  try {
    for (const [relative, content] of files) {
      const safe = safeRelativePath(relative);
      const target = path.join(stagingDir, ...safe.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    const backupDir = `${outDir}.old-${randomUUID().slice(0, 8)}`;
    let hadExisting = false;
    try {
      await rename(outDir, backupDir);
      hadExisting = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
    try {
      await rename(stagingDir, outDir);
    } catch (error) {
      if (hadExisting) await rename(backupDir, outDir).catch(() => undefined);
      throw error;
    }
    if (hadExisting) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function printHelp(): void {
  console.log(`ChannelScope — static site generator (Day 5, Fail-Closed)

Usage:
  node site/build.ts [options]

Reads channels, snapshots and post metrics from D1 (never message content) and
generates Arabic RTL HTML pages for Cloudflare Pages:

  index.html                  Home: 30-second Media Kit tool + channel leaderboard
  ads/index.html              Advertisers landing page (10-day validation)
  monetize/index.html         Channel owners landing page (10-day validation)
  c/<channel>/index.html      Channel pages (noindex below 7 snapshots, index,follow at 7+)
  sitemap.xml                 Only indexable pages (home + ads + monetize + channels with 7+ snapshots)
  robots.txt                  Points crawlers at sitemap.xml
  assets/style.css, assets/track.js, 404.html, _headers

Options:
  --out <dir>             Output directory (default: site/dist)
  --db <name>             D1 database name/binding (default: channelscope-db)
  --remote                Read from remote D1 (default: local D1 via Wrangler)
  --sqlite <path>         Read from a plain SQLite file instead of Wrangler (offline/tests)
  --site-base-url <url>   Public site base URL (default: SITE_BASE_URL or https://channelscope.pages.dev)
  --bot-url <url>         Telegram bot URL (default: TELEGRAM_BOT_URL / TELEGRAM_BOT_USERNAME)
  -h, --help              Show this help

Exit codes: 0 = generated, 1 = runtime/build failure (nothing replaced), 2 = invalid arguments.
`);
}

export function parseBuildCliOptions(args: string[]): BuildCliOptions | null {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      allowPositionals: false,
      options: {
        out: { type: "string" },
        db: { type: "string" },
        remote: { type: "boolean" },
        sqlite: { type: "string" },
        "site-base-url": { type: "string" },
        "bot-url": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BuildArgumentError(message);
  }
  if (parsedArgs.values.help) return null;

  const outRaw = parsedArgs.values.out?.trim() || DEFAULT_OUT_DIR;
  const dbName = parsedArgs.values.db?.trim() || DEFAULT_DB_NAME;
  const sqlitePath = parsedArgs.values.sqlite?.trim() ? path.resolve(process.cwd(), parsedArgs.values.sqlite) : null;
  let baseUrl: string;
  let botUrl: string;
  try {
    baseUrl = resolveBaseUrl(parsedArgs.values["site-base-url"]);
    botUrl = resolveBotUrl(parsedArgs.values["bot-url"]);
  } catch (error) {
    throw new BuildArgumentError(error instanceof Error ? error.message : String(error));
  }
  return {
    outDir: path.resolve(process.cwd(), outRaw),
    dbName,
    remote: parsedArgs.values.remote === true,
    sqlitePath,
    baseUrl,
    botUrl,
  };
}

async function main(): Promise<number> {
  let options: BuildCliOptions | null;
  try {
    options = parseBuildCliOptions(process.argv.slice(2));
  } catch (error) {
    if (error instanceof BuildArgumentError) {
      console.error(`Argument error: ${error.message}`);
      console.error("Run with --help for usage.");
      return 2;
    }
    throw error;
  }
  if (options === null) {
    printHelp();
    return 0;
  }

  try {
    const data = await loadSiteDataForCli({
      dbName: options.dbName,
      remote: options.remote,
      sqlitePath: options.sqlitePath,
    });
    const files = generateSiteFiles(data, { baseUrl: options.baseUrl, botUrl: options.botUrl });
    await writeSiteFiles(options.outDir, files);

    const indexable = data.channels.filter((channel) => channel.indexable).length;
    const noindex = data.channels.length - indexable;
    const sitemapUrls = indexable + 3; // home + /ads/ + /monetize/ + indexable channels
    console.log("ChannelScope — static site generated");
    console.log(`Output: ${options.outDir}`);
    console.log(`Site base URL: ${options.baseUrl}`);
    console.log(`Bot URL: ${options.botUrl}`);
    console.log(
      `Channels: ${data.channels.length} (indexable: ${indexable}, noindex: ${noindex}); sitemap URLs: ${sitemapUrls}; files: ${files.size}`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Site build FAILED (Fail-Closed, existing output kept): ${message}`);
    return 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error("Site build fatal error:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
