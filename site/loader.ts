import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runWrangler, WRANGLER_CONFIG } from "../scripts/wrangler.ts";
import { SITE_SQL, loadSiteDataFromExecutor, type SiteData, type SqlExecutor } from "./model.ts";

/**
 * Read-only data loaders for the Day 5 CLIs.
 *
 * - Default: `wrangler d1 execute <db> --local|--remote --json` (Cloudflare D1).
 * - Offline/tests: `--sqlite <file>` reads a plain SQLite database with node:sqlite.
 * Any failure (missing tables, invalid JSON, wrangler error) fails closed.
 */

export interface SiteDataLoadOptions {
  dbName: string;
  remote: boolean;
  sqlitePath?: string | null;
  configPath?: string;
  now?: Date;
}

const MAX_ERROR_DETAIL = 500;

function compactDetail(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > MAX_ERROR_DETAIL ? `${normalized.slice(0, MAX_ERROR_DETAIL - 1)}…` : normalized;
}

export function parseWranglerRows(stdout: string): Record<string, unknown>[] {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Wrangler returned no JSON output");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("[");
    const end = trimmed.lastIndexOf("]");
    if (start < 0 || end <= start) throw new Error("Wrangler output is not valid JSON");
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      throw new Error("Wrangler output is not valid JSON");
    }
  }
  if (!Array.isArray(parsed)) throw new Error("Unexpected Wrangler JSON output shape");

  const rows: Record<string, unknown>[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const result = (entry as { results?: unknown }).results;
    if (!Array.isArray(result)) continue;
    for (const row of result) {
      if (row !== null && typeof row === "object" && !Array.isArray(row)) {
        rows.push(row as Record<string, unknown>);
      }
    }
  }
  return rows;
}

export function createWranglerSqlExecutor(options: {
  dbName: string;
  remote: boolean;
  configPath?: string;
}): SqlExecutor {
  return async (sql: string) => {
    const modeFlag = options.remote ? "--remote" : "--local";
    const result = runWrangler(
      ["d1", "execute", options.dbName, modeFlag, "--json", "--command", sql, "-c", options.configPath ?? WRANGLER_CONFIG],
      { stdio: "pipe" },
    );
    if (result.status !== 0) {
      const detail = compactDetail(result.stderr || result.stdout || `exit code ${result.status}`);
      throw new Error(`Wrangler d1 execute (${options.remote ? "remote" : "local"}) failed: ${detail}`);
    }
    return parseWranglerRows(result.stdout);
  };
}

export async function loadSiteDataWithWrangler(options: {
  dbName: string;
  remote: boolean;
  configPath?: string;
  now?: Date;
}): Promise<SiteData> {
  return loadSiteDataFromExecutor(createWranglerSqlExecutor(options), options.now);
}

export async function loadSiteDataFromSqliteFile(sqlitePath: string, now: Date = new Date()): Promise<SiteData> {
  if (!existsSync(sqlitePath)) throw new Error(`SQLite file not found: ${sqlitePath}`);
  const raw = new DatabaseSync(sqlitePath);
  try {
    return await loadSiteDataFromExecutor(async (sql) => {
      const statement = raw.prepare(sql);
      return statement.all() as unknown as Record<string, unknown>[];
    }, now);
  } finally {
    raw.close();
  }
}

export async function loadSiteDataForCli(options: SiteDataLoadOptions): Promise<SiteData> {
  const sqlitePath = options.sqlitePath?.trim();
  if (sqlitePath) return loadSiteDataFromSqliteFile(sqlitePath, options.now);
  return loadSiteDataWithWrangler({
    dbName: options.dbName,
    remote: options.remote,
    configPath: options.configPath,
    now: options.now,
  });
}

export { SITE_SQL };
