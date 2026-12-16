import type { D1DatabaseLike } from "../../shared/d1.ts";

export interface Env {
  /** D1 binding (declared in wrangler.toml as [[d1_databases]] binding = "DB"). */
  DB: D1DatabaseLike;
  /** Watch-only BEP20 account/change xpub (Worker secret; never a seed or private key). */
  BEP20_XPUB?: string;
  /** Telegram bot token from BotFather (Worker secret). */
  TELEGRAM_BOT_TOKEN?: string;
  /** Secret configured via setWebhook(secret_token=...) / TELEGRAM_WEBHOOK_SECRET. */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** Optional public base URL for Media Kit links. Falls back to the request origin. */
  PUBLIC_BASE_URL?: string;
  /** Optional public Telegram bot URL used in Media Kit growth CTAs. */
  TELEGRAM_BOT_URL?: string;
  /** Origin serving the static site build that the Worker mirrors at its own root. */
  SITE_MIRROR_ORIGIN?: string;
  /** Optional freshness window before the bot re-fetches t.me instead of using D1 (default 24h). */
  SNAPSHOT_MAX_AGE_HOURS?: string;
  /** Optional override for local mock testing only (defaults to https://api.telegram.org). */
  TELEGRAM_API_BASE?: string;
  /** Optional comma-separated BSC RPC URLs (free public endpoints are used by default). */
  BSC_RPC_URLS?: string;
  /** Optional number of recent blocks to scan on the very first monitor run (default 5000). */
  DEPOSIT_LOOKBACK_BLOCKS?: string;
}
