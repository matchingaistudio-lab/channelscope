import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { INDEXNOW_ENDPOINT, INDEXNOW_KEY } from "../shared/indexnow.ts";

/**
 * IndexNow submitter (Day 7 growth loop).
 *
 * Reads the generated sitemap.xml (eligible public URLs only) and submits them
 * to the IndexNow endpoint (Bing, Yandex, Seznam, Naver, ...). The verification
 * key file `${key}.txt` is emitted by site/build.ts and served from the site root.
 * `--dry-run` prints the exact JSON payload without any network call or secrets.
 */

export class IndexNowArgumentError extends Error {}

export interface IndexNowPayload {
  host: string;
  key: string;
  keyLocation: string;
  urlList: string[];
}

export interface IndexNowCliOptions {
  dryRun: boolean;
  sitemapPath: string;
  key: string;
  keyLocation: string | null;
  endpoint: string;
}

export function extractSitemapUrls(xml: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const pattern = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const decoded = match[1].replace(/&amp;/g, "&").trim();
    let parsed: URL;
    try {
      parsed = new URL(decoded);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    if (parsed.username || parsed.password) continue;
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
  }
  return urls;
}

export function buildIndexNowPayload(
  urls: string[],
  key: string,
  keyLocation?: string | null,
): IndexNowPayload {
  const normalizedKey = key.trim();
  if (!/^[A-Za-z0-9-]{8,128}$/.test(normalizedKey)) {
    throw new Error("IndexNow key must be 8-128 characters of [A-Za-z0-9-]");
  }

  let host: string | null = null;
  const urlList: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid URL for IndexNow: ${raw}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`IndexNow URLs must use http(s): ${raw}`);
    }
    if (parsed.username || parsed.password) {
      throw new Error("IndexNow URLs must not contain credentials");
    }
    if (host === null) host = parsed.host;
    if (parsed.host !== host) {
      throw new Error("IndexNow submission URLs must share a single host");
    }
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    urlList.push(normalized);
  }
  if (host === null || urlList.length === 0) {
    throw new Error("No URLs to submit to IndexNow");
  }

  const origin = new URL(urlList[0]).origin;
  const explicitKeyLocation = keyLocation?.trim();
  let resolvedKeyLocation = explicitKeyLocation || `${origin}/${normalizedKey}.txt`;
  if (explicitKeyLocation) {
    let parsedKeyUrl: URL;
    try {
      parsedKeyUrl = new URL(explicitKeyLocation);
    } catch {
      throw new Error("--key-location must be an absolute http(s) URL");
    }
    if (parsedKeyUrl.protocol !== "https:" && parsedKeyUrl.protocol !== "http:") {
      throw new Error("--key-location must be an absolute http(s) URL");
    }
    resolvedKeyLocation = parsedKeyUrl.toString();
  }

  return { host, key: normalizedKey, keyLocation: resolvedKeyLocation, urlList };
}

export interface SubmitIndexNowResult {
  status: number;
  ok: boolean;
  attempts?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries transient IndexNow failures (usually the key file not yet visible on
 * the freshly deployed origin) a few times before failing closed.
 */
export async function submitIndexNowWithRetry(
  payload: IndexNowPayload,
  options: {
    endpoint?: string;
    fetchImpl?: typeof fetch;
    attempts?: number;
    retryDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<SubmitIndexNowResult> {
  const attempts = Math.max(1, Math.min(5, Math.trunc(options.attempts ?? 3)));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 3_000);
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await submitIndexNow(payload, {
        endpoint: options.endpoint,
        fetchImpl: options.fetchImpl,
      });
      return { ...result, attempts: attempt };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const retryable = /HTTP (403|408|429|5\d\d)|request failed/i.test(message);
      if (attempt >= attempts || !retryable) break;
      await sleep(retryDelayMs * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}


export async function submitIndexNow(
  payload: IndexNowPayload,
  options: { endpoint?: string; fetchImpl?: typeof fetch } = {},
): Promise<SubmitIndexNowResult> {
  const endpoint = options.endpoint?.trim() || INDEXNOW_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`IndexNow request failed: ${message}`);
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).replace(/\s+/g, " ").trim().slice(0, 200);
    } catch {
      detail = "";
    }
    throw new Error(`IndexNow rejected submission (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  return { status: response.status, ok: true };
}

function printHelp(): void {
  console.log(`ChannelScope — IndexNow submitter (Day 7)

Usage:
  node scripts/indexnow.ts [options]

Reads the generated sitemap.xml (public eligible pages only), builds the
IndexNow payload and POSTs it to the IndexNow endpoint. The key file
"${INDEXNOW_KEY}.txt" must be served from the site root (site/build.ts emits it).

Options:
  --sitemap <path>       Sitemap XML path (default: site/dist/sitemap.xml)
  --key <key>            IndexNow key (default: ${INDEXNOW_KEY})
  --key-location <url>   Public URL of the key file (default: <origin>/<key>.txt)
  --endpoint <url>       IndexNow endpoint (default: ${INDEXNOW_ENDPOINT})
  --dry-run              Print the payload and exit without network
  -h, --help             Show this help

Exit codes: 0 = submitted/dry-run OK, 1 = failure, 2 = invalid arguments.
`);
}

export function parseIndexNowCliOptions(args: string[]): IndexNowCliOptions | null {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        sitemap: { type: "string" },
        key: { type: "string" },
        "key-location": { type: "string" },
        endpoint: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new IndexNowArgumentError(error instanceof Error ? error.message : String(error));
  }
  if (parsedArgs.values.help) return null;

  const sitemapRaw = parsedArgs.values.sitemap?.trim();
  const endpointRaw = parsedArgs.values.endpoint?.trim();
  if (endpointRaw) {
    try {
      const parsed = new URL(endpointRaw);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("protocol");
    } catch {
      throw new IndexNowArgumentError("--endpoint must be an absolute http(s) URL");
    }
  }
  return {
    dryRun: parsedArgs.values["dry-run"] === true,
    sitemapPath: path.resolve(process.cwd(), sitemapRaw || path.join("site", "dist", "sitemap.xml")),
    key: parsedArgs.values.key?.trim() || INDEXNOW_KEY,
    keyLocation: parsedArgs.values["key-location"]?.trim() || null,
    endpoint: endpointRaw || INDEXNOW_ENDPOINT,
  };
}

async function main(): Promise<number> {
  let options: IndexNowCliOptions | null;
  try {
    options = parseIndexNowCliOptions(process.argv.slice(2));
  } catch (error) {
    if (error instanceof IndexNowArgumentError) {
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
    const xml = await readFile(options.sitemapPath, "utf8");
    const payload = buildIndexNowPayload(extractSitemapUrls(xml), options.key, options.keyLocation);
    if (options.dryRun) {
      console.log(JSON.stringify(payload, null, 2));
      console.log(
        `DRY RUN: IndexNow payload prepared for ${payload.urlList.length} URL(s) on ${payload.host} (key file ${payload.keyLocation}); no request sent.`,
      );
      return 0;
    }
    const result = await submitIndexNowWithRetry(payload, { endpoint: options.endpoint });
    console.log(
      `IndexNow submission accepted (HTTP ${result.status}) for ${payload.urlList.length} URL(s) on ${payload.host} (attempt ${result.attempts ?? 1}).`,
    );
    return 0;
  } catch (error) {
    console.error(`IndexNow FAILED: ${error instanceof Error ? error.message : String(error)}`);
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
      console.error("IndexNow fatal error:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
