import type { ChannelOutcome, OutcomeStatus } from "./gate.ts";
import { parseChannelPage } from "./parse.ts";

const MAX_ATTEMPTS = 3;
const MAX_BODY_SNIPPET = 160;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function compact(value: string, maxLength = MAX_BODY_SNIPPET): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message) return `${error.message} (${cause.message})`;
  return error.message;
}

function retryDelayMs(response: Response | null, attempt: number): number {
  const header = response?.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
  }
  return 1000 * attempt;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function emptyOutcome(
  username: string,
  url: string,
  status: OutcomeStatus,
  httpStatus: number | null,
  attempts: number,
  durationMs: number,
  error: string,
): ChannelOutcome {
  return {
    username,
    url,
    status,
    httpStatus,
    attempts,
    durationMs,
    error,
    title: null,
    subscribersRaw: null,
    subscribers: null,
    posts: [],
    signals: {
      infoNodes: 0,
      pageNodes: 0,
      messageWrapNodes: 0,
      messageNodes: 0,
      dataPostNodes: 0,
      counterNodes: 0,
    },
  };
}

/**
 * Fetches a public Telegram channel preview sequentially, with a short backoff
 * retry for 408/425/429/5xx. Never uses proxies or credentials.
 */
export async function fetchChannelOutcome(username: string, timeoutMs: number): Promise<ChannelOutcome> {
  const url = `https://t.me/s/${username}`;
  const startedAt = Date.now();
  let attempts = 0;
  let httpStatus: number | null = null;
  let lastKind: "http_error" | "fetch_error" = "fetch_error";
  let lastError = "unknown error";

  while (attempts < MAX_ATTEMPTS) {
    attempts += 1;
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
          "user-agent": "ChannelScopeDataGate/0.2 (public preview check)",
        },
      });
      httpStatus = response.status;

      if (response.ok) {
        const html = await response.text();
        const parsed = parseChannelPage(html);
        return {
          username,
          url,
          status: parsed.status,
          httpStatus,
          attempts,
          durationMs: Date.now() - startedAt,
          error: parsed.issue,
          title: parsed.title,
          subscribersRaw: parsed.subscribersRaw,
          subscribers: parsed.subscribers,
          posts: parsed.posts,
          signals: parsed.signals,
        };
      }

      lastKind = "http_error";
      const body = await response.text().catch(() => "");
      const snippet = body ? `: ${compact(body.replace(/<[^>]+>/g, " "))}` : "";
      lastError = `HTTP ${response.status}${snippet}`;

      if (!isRetryableStatus(response.status) || attempts >= MAX_ATTEMPTS) break;
      const wait = retryDelayMs(response, attempts);
      process.stderr.write(`  retry ${attempts}/${MAX_ATTEMPTS - 1} for ${username} in ${wait} ms (${lastError})\n`);
      await sleep(wait);
    } catch (error) {
      lastKind = "fetch_error";
      lastError = `fetch error: ${compact(describeError(error))}`;
      if (attempts >= MAX_ATTEMPTS) break;
      const wait = retryDelayMs(null, attempts);
      process.stderr.write(`  retry ${attempts}/${MAX_ATTEMPTS - 1} for ${username} in ${wait} ms (${lastError})\n`);
      await sleep(wait);
    }
  }

  return emptyOutcome(
    username,
    url,
    lastKind,
    httpStatus,
    attempts,
    Date.now() - startedAt,
    compact(lastError, 300),
  );
}
