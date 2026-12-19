import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

/**
 * Telegram bot profile sync (Day 7 growth loop).
 *
 * Updates the bot's public profile copy and command menu via Bot API:
 *   setMyName, setMyShortDescription, setMyDescription, setMyCommands.
 * Highlights the 30-second Media Kit, Inline Mode in groups, ads and USDT
 * subscriptions. `--dry-run` prints the payloads without network or secrets.
 *
 * Note: Inline Mode itself must be enabled once by the bot owner in BotFather
 * (`/setinline`); Telegram has no Bot API method to turn it on.
 */

const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 10_000;

export const BOT_PROFILE = {
  name: "ChannelScope",
  shortDescription: "Media Kit لقناتك في 30 ثانية + ترتيب قنوات الكريبتو العربية على تيليجرام.",
  description: [
    "ChannelScope — تحليلات قنوات الكريبتو العربية على تيليجرام.",
    "",
    "🚀 أنشئ Media Kit لقناتك في 30 ثانية: أرسل معرف القناة العامة (@channel).",
    "🧩 داخل المجموعات: اكتب @ChannelScopeeBot ثم اسم القناة (وضع Inline).",
    "📣 للمعلنين: اطلب حجز إعلان موثّق في قنوات الكريبتو العربية.",
    "💰 لأصحاب القنوات: سجّل قناتك للاشتراك الشهري بالـUSDT (BEP20).",
    "",
    "🔒 نقرأ الصفحات العامة t.me/s فقط ولا نحتفظ بمحتوى الرسائل.",
    "🧪 تجربة 10 أيام: نجمع الطلبات والاهتمام فقط — لا يوجد دفع الآن.",
  ].join("\n"),
  commands: [
    { command: "start", description: "ابدأ وأنشئ Media Kit لقناتك" },
    { command: "link", description: "اربط قناتك بحساب Pro: /link @channel" },
    { command: "cancel", description: "ألغِ أي عملية جارية" },
  ],
} as const;

export interface BotProfilePlanStep {
  method: string;
  payload: Record<string, unknown>;
}

export function buildBotProfilePlan(): BotProfilePlanStep[] {
  return [
    { method: "setMyName", payload: { name: BOT_PROFILE.name } },
    { method: "setMyShortDescription", payload: { short_description: BOT_PROFILE.shortDescription } },
    { method: "setMyDescription", payload: { description: BOT_PROFILE.description } },
    {
      method: "setMyCommands",
      payload: { commands: BOT_PROFILE.commands.map((command) => ({ ...command })) },
    },
  ];
}

function redact(value: string, token: string): string {
  return token ? value.split(token).join("***") : value;
}

export async function applyBotProfile(options: {
  token: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}): Promise<string[]> {
  const token = options.token.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const apiBase = (options.apiBase?.trim() || DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const completed: string[] = [];

  for (const step of buildBotProfilePlan()) {
    let response: Response;
    try {
      response = await fetchImpl(`${apiBase}/bot${token}/${step.method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(step.payload),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error), token);
      throw new Error(`Telegram ${step.method} request failed: ${message}`);
    }

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    const okFlag = parsed && typeof parsed === "object" ? (parsed as { ok?: unknown }).ok : undefined;
    if (!response.ok || okFlag === false) {
      const rawDescription =
        parsed && typeof parsed === "object" && typeof (parsed as { description?: unknown }).description === "string"
          ? (parsed as { description: string }).description
          : "request rejected";
      const description = redact(rawDescription, token);
      throw new Error(
        response.ok
          ? `Telegram ${step.method} failed: ${description}`
          : `Telegram ${step.method} failed (HTTP ${response.status}): ${description}`,
      );
    }
    completed.push(step.method);
  }
  return completed;
}

export class BotProfileArgumentError extends Error {}

export interface BotProfileCliOptions {
  dryRun: boolean;
  apiBase: string | null;
}

function printHelp(): void {
  console.log(`ChannelScope — Telegram bot profile sync (Day 7)

Usage:
  node scripts/telegram-profile.ts [options]

Updates the bot's public name, short description, description and command menu
(setMyName, setMyShortDescription, setMyDescription, setMyCommands).
Real publishing requires TELEGRAM_BOT_TOKEN in the environment (not with --dry-run).
Inline Mode itself must be enabled once by the bot owner in BotFather (/setinline).

Options:
  --dry-run     Print the Bot API plan and exit without network or secrets
  -h, --help    Show this help

Exit codes: 0 = synced or dry-run OK, 1 = failure, 2 = invalid arguments.
`);
}

export function parseBotProfileCliOptions(args: string[]): BotProfileCliOptions | null {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new BotProfileArgumentError(error instanceof Error ? error.message : String(error));
  }
  if (parsedArgs.values.help) return null;
  return {
    dryRun: parsedArgs.values["dry-run"] === true,
    apiBase: process.env.TELEGRAM_API_BASE?.trim() || null,
  };
}

async function main(): Promise<number> {
  let options: BotProfileCliOptions | null;
  try {
    options = parseBotProfileCliOptions(process.argv.slice(2));
  } catch (error) {
    if (error instanceof BotProfileArgumentError) {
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

  const plan = buildBotProfilePlan();
  if (options.dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    console.log("DRY RUN: Telegram bot profile plan prepared; no request sent and no token read.");
    return 0;
  }

  try {
    const token = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
    const completed = await applyBotProfile({
      token,
      apiBase: process.env.TELEGRAM_API_BASE,
    });
    console.log(`Telegram bot profile synced: ${completed.join(", ")}.`);
    return 0;
  } catch (error) {
    console.error(`Bot profile sync FAILED: ${error instanceof Error ? error.message : String(error)}`);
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
      console.error("Bot profile fatal error:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
