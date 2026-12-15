import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../../shared/d1.ts";

interface SqliteRunInfo {
  changes?: number | bigint;
  lastInsertRowid?: number | bigint;
}

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): SqliteRunInfo;
}

interface SqliteRaw {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row };
}

class SqliteD1Statement implements D1PreparedStatementLike {
  private readonly raw: SqliteRaw;
  private readonly query: string;
  private readonly params: unknown[];

  constructor(raw: SqliteRaw, query: string, params: unknown[] = []) {
    this.raw = raw;
    this.query = query;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqliteD1Statement(this.raw, this.query, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const statement = this.raw.prepare(this.query);
    const row = statement.get(...this.params);
    if (!row) return null;
    if (colName !== undefined) return (row[colName] ?? null) as T | null;
    return plainRow(row) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }> {
    const statement = this.raw.prepare(this.query);
    const rows = statement.all(...this.params).map(plainRow) as T[];
    return { results: rows, success: true };
  }

  async run(): Promise<D1ResultLike> {
    const statement = this.raw.prepare(this.query);
    const info = statement.run(...this.params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
      },
    };
  }
}

/** In-memory D1-compatible adapter backed by Node 24's built-in node:sqlite. */
export class SqliteD1Database implements D1DatabaseLike {
  private readonly raw: SqliteRaw;

  constructor() {
    this.raw = new DatabaseSync(":memory:") as unknown as SqliteRaw;
    this.raw.exec("PRAGMA foreign_keys = ON;");
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqliteD1Statement(this.raw, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]> {
    const results: D1ResultLike<T>[] = [];
    this.raw.exec("BEGIN");
    try {
      for (const statement of statements) {
        results.push((await statement.run()) as D1ResultLike<T>);
      }
      this.raw.exec("COMMIT");
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
    return results;
  }

  close(): void {
    this.raw.close();
  }
}

export function readSchemaSql(): string {
  return readFileSync(path.join(import.meta.dirname, "..", "..", "schema.sql"), "utf8");
}

export function createTestDatabase(): SqliteD1Database {
  const db = new SqliteD1Database();
  db.exec(readSchemaSql());
  return db;
}

export function readTestXpub(): string {
  const envExample = readFileSync(path.join(import.meta.dirname, "..", "..", ".env.example"), "utf8");
  const match = envExample.match(/^BEP20_XPUB=(xpub[1-9A-HJ-NP-Za-km-z]+)\s*$/m);
  if (!match) throw new Error("BEP20_XPUB test xpub must exist in .env.example");
  return match[1];
}
