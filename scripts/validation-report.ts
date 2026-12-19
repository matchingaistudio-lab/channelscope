import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { createWranglerSqlExecutor } from "../site/loader.ts";
import type { SqlExecutor } from "../site/model.ts";

/**
 * ChannelScope — 10-day dual validation report (Day 6).
 *
 * Reads `validation_leads` and `validation_events` from D1 (local/remote via
 * Wrangler) or a plain SQLite file (`--sqlite`, for tests/offline) and prints:
 *   - funnel metrics for both candidate models (/ads and /monetize)
 *   - threshold pass/fail per model
 *   - a deterministic go/extend/stop decision
 *
 * No payments, no custody, no message content, and no secrets are involved.
 */

export const TRIAL_WINDOW_DAYS = 10;

export interface ValidationThresholds {
  ads: {
    visits: number;
    botStarts: number;
    qualifiedLeads: number;
    verifiedClaims: number;
  };
  monetize: {
    visits: number;
    botStarts: number;
    payingOwnerLeads: number;
  };
}

export const VALIDATION_THRESHOLDS: ValidationThresholds = {
  ads: { visits: 50, botStarts: 15, qualifiedLeads: 3, verifiedClaims: 2 },
  monetize: { visits: 50, botStarts: 10, payingOwnerLeads: 5 },
};

export interface ValidationLeadRow {
  leadType: string;
  status: string;
  source: string | null;
  channelUsername: string | null;
  answers: Record<string, unknown>;
  createdAt: string;
}

export interface ValidationEventRow {
  eventName: string;
  source: string | null;
  page: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface ValidationMetrics {
  eventsTotal: number;
  leadsTotal: number;
  adsViews: number;
  adsCtaClicks: number;
  adsBotStarts: number;
  monetizeViews: number;
  monetizeCtaClicks: number;
  monetizeBotStarts: number;
  advertiserLeads: number;
  qualifiedAdvertiserLeads: number;
  ownerLeads: number;
  payingOwnerLeads: number;
  interestedOwnerLeads: number;
  claimLeads: number;
  verifiedClaims: number;
}

export interface ModelCheck {
  key: "ads" | "monetize";
  label: string;
  passed: boolean;
  checks: Array<{ label: string; value: number; target: number; met: boolean }>;
}

export type ValidationDecision =
  | "ads_winner"
  | "monetize_winner"
  | "both_validated"
  | "inconclusive_distribution"
  | "neither_validated";

export interface ValidationReport {
  generatedAt: string;
  windowDays: number;
  metrics: ValidationMetrics;
  models: { ads: ModelCheck; monetize: ModelCheck };
  decision: ValidationDecision;
  decisionLabel: string;
  recommendation: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Treat corrupt answers/metadata as empty; never fail the report on one bad row.
  }
  return {};
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function startSourceMatches(source: string | null, prefix: string): boolean {
  if (!source) return false;
  return source === prefix || source.startsWith(`${prefix}_`);
}

export function summarizeValidation(
  events: ValidationEventRow[],
  leads: ValidationLeadRow[],
  options: { now?: Date; windowDays?: number } = {},
): ValidationReport {
  const now = options.now ?? new Date();
  const windowDays =
    options.windowDays !== undefined && Number.isFinite(options.windowDays) && options.windowDays > 0
      ? Math.floor(options.windowDays)
      : TRIAL_WINDOW_DAYS;
  const cutoffMs = now.getTime() - windowDays * 86_400_000;

  const inWindow = (createdAt: string): boolean => {
    const parsed = Date.parse(createdAt);
    if (!Number.isFinite(parsed)) return true;
    return parsed >= cutoffMs;
  };

  const metrics: ValidationMetrics = {
    eventsTotal: 0,
    leadsTotal: 0,
    adsViews: 0,
    adsCtaClicks: 0,
    adsBotStarts: 0,
    monetizeViews: 0,
    monetizeCtaClicks: 0,
    monetizeBotStarts: 0,
    advertiserLeads: 0,
    qualifiedAdvertiserLeads: 0,
    ownerLeads: 0,
    payingOwnerLeads: 0,
    interestedOwnerLeads: 0,
    claimLeads: 0,
    verifiedClaims: 0,
  };

  for (const event of events) {
    if (event.eventName === "claim_verified") continue;
    if (!inWindow(event.createdAt)) continue;
    metrics.eventsTotal += 1;
    switch (event.eventName) {
      case "ads_view":
        metrics.adsViews += 1;
        break;
      case "monetize_view":
        metrics.monetizeViews += 1;
        break;
      case "bot_start":
        if (startSourceMatches(event.source, "start:ads")) metrics.adsBotStarts += 1;
        if (startSourceMatches(event.source, "start:monetize")) metrics.monetizeBotStarts += 1;
        break;
      case "cta_click":
        if (event.source === "home_ads" || (event.source?.startsWith("ads_") ?? false)) {
          metrics.adsCtaClicks += 1;
        }
        if (event.source === "home_monetize" || (event.source?.startsWith("monetize_") ?? false)) {
          metrics.monetizeCtaClicks += 1;
        }
        break;
      default:
        break;
    }
  }

  for (const lead of leads) {
    if (!inWindow(lead.createdAt)) continue;
    metrics.leadsTotal += 1;
    switch (lead.leadType) {
      case "advertiser": {
        metrics.advertiserLeads += 1;
        const qualified = lead.status === "qualified" || lead.answers.qualified === true;
        if (qualified) metrics.qualifiedAdvertiserLeads += 1;
        break;
      }
      case "owner": {
        metrics.ownerLeads += 1;
        const currentlyPaid = lead.answers.currently_paid === true;
        const interested = lead.answers.interested === true || currentlyPaid;
        if (currentlyPaid) metrics.payingOwnerLeads += 1;
        if (interested) metrics.interestedOwnerLeads += 1;
        break;
      }
      case "claim": {
        metrics.claimLeads += 1;
        if (lead.status === "verified") metrics.verifiedClaims += 1;
        break;
      }
      default:
        break;
    }
  }

  const thresholds = VALIDATION_THRESHOLDS;
  const adsChecks = [
    { label: "زيارات صفحة المعلنين", value: metrics.adsViews, target: thresholds.ads.visits },
    { label: "بدء البوت من روابط المعلنين", value: metrics.adsBotStarts, target: thresholds.ads.botStarts },
    { label: "طلبات معلنين مؤهلة (≥ $100)", value: metrics.qualifiedAdvertiserLeads, target: thresholds.ads.qualifiedLeads },
    { label: "توثيق ملكية قنوات ناجح", value: metrics.verifiedClaims, target: thresholds.ads.verifiedClaims },
  ].map((check) => ({ ...check, met: check.value >= check.target }));

  const monetizeChecks = [
    { label: "زيارات صفحة أصحاب القنوات", value: metrics.monetizeViews, target: thresholds.monetize.visits },
    { label: "بدء البوت من روابط أصحاب القنوات", value: metrics.monetizeBotStarts, target: thresholds.monetize.botStarts },
    { label: "أصحاب قنوات يبيعون اشتراكًا مدفوعًا حاليًا", value: metrics.payingOwnerLeads, target: thresholds.monetize.payingOwnerLeads },
  ].map((check) => ({ ...check, met: check.value >= check.target }));

  const ads: ModelCheck = {
    key: "ads",
    label: "سوق الإعلانات الموثّق",
    passed: adsChecks.every((check) => check.met),
    checks: adsChecks,
  };
  const monetize: ModelCheck = {
    key: "monetize",
    label: "اشتراكات USDT للقنوات",
    passed: monetizeChecks.every((check) => check.met),
    checks: monetizeChecks,
  };

  const totalVisits = metrics.adsViews + metrics.monetizeViews;
  let decision: ValidationDecision;
  let decisionLabel: string;
  let recommendation: string;

  if (ads.passed && monetize.passed) {
    decision = "both_validated";
    decisionLabel = "الفكرتان حازتا على إشارة طلب — اختر واحدة للبناء الكامل";
    recommendation =
      "اختر النموذج الأقل تعقيدًا تشغيليًا أو الذي جاءت طلباته من قنوات أكبر؛ ابدأ بأول 5 صفقات/عملاء يدويًا عبر الكود قبل أي أتمتة دفع.";
  } else if (ads.passed) {
    decision = "ads_winner";
    decisionLabel = "سوق الإعلانات الموثّق حاز على أعلى إشارة طلب";
    recommendation =
      "ابدأ بأول 5 صفقات إعلانية موثّقة بعمولة 0% ثم 10% بعد التحقق الآلي من النشر والمشاهدات، مع بقاء الدفع USDT مباشرةً لصاحب القناة.";
  } else if (monetize.passed) {
    decision = "monetize_winner";
    decisionLabel = "اشتراكات USDT للقنوات حازت على أعلى إشارة طلب";
    recommendation =
      "ابنِ صفحة اشتراك عربية + إدارة وصول آلية عبر البوت لأول 5 أصحاب قنوات يبيعون اشتراكات مدفوعة حاليًا، مع دفع USDT BEP20 مباشر.";
  } else if (totalVisits < 100) {
    decision = "inconclusive_distribution";
    decisionLabel = "غير حاسم — المشكلة في التوزيع لا في الفكرة";
    recommendation =
      "لم نصل إلى 100 زيارة للصفحتين. مدّد القياس إلى 30 يومًا مع تحسين التوزيع المجاني (منشور الترتيب + صفحات القنوات)، ولا تبنِ أي دفع قبل ذلك.";
  } else {
    decision = "neither_validated";
    decisionLabel = "لا توجد إشارة طلب كافية لأي من الفكرتين";
    recommendation =
      "أوقف التوسع في الفكرتين أو أعد صياغة العرض؛ لا تبنِ دفعًا/أتمتة قبل ظهور 3 طلبات مؤهلة أو 5 أصحاب قنوات يدفعون.";
  }

  return {
    generatedAt: now.toISOString(),
    windowDays,
    metrics,
    models: { ads, monetize },
    decision,
    decisionLabel,
    recommendation,
  };
}

export function formatValidationReport(report: ValidationReport): string {
  const lines: string[] = [
    "🧪 ChannelScope — تقرير تجربة التحقق المزدوجة (10 أيام)",
    `🕒 وُلد التقرير: ${report.generatedAt} · النافذة: آخر ${report.windowDays} يوم`,
    "",
    "📊 مؤشرات الصفحات والبوت:",
    `  • صفحة المعلنين: ${report.metrics.adsViews} زيارة · ${report.metrics.adsCtaClicks} نقرة CTA · ${report.metrics.adsBotStarts} بدء بوت`,
    `  • صفحة أصحاب القنوات: ${report.metrics.monetizeViews} زيارة · ${report.metrics.monetizeCtaClicks} نقرة CTA · ${report.metrics.monetizeBotStarts} بدء بوت`,
    "",
    "📋 الطلبات:",
    `  • معلنون: ${report.metrics.advertiserLeads} طلب (${report.metrics.qualifiedAdvertiserLeads} مؤهل ≥ $100)`,
    `  • أصحاب قنوات: ${report.metrics.ownerLeads} طلب (${report.metrics.payingOwnerLeads} يبيعون اشتراكًا مدفوعًا حاليًا · ${report.metrics.interestedOwnerLeads} مهتمون)`,
    `  • توثيق ملكية: ${report.metrics.claimLeads} محاولة (${report.metrics.verifiedClaims} موثّقة)`,
    "",
  ];

  for (const model of [report.models.ads, report.models.monetize]) {
    lines.push(`${model.passed ? "✅" : "❌"} ${model.label} — ${model.passed ? "اجتاز العتبات" : "لم يجتز العتبات"}`);
    for (const check of model.checks) {
      lines.push(`  ${check.met ? "✓" : "✗"} ${check.label}: ${check.value} / ${check.target}`);
    }
    lines.push("");
  }

  lines.push(`🧭 القرار: ${report.decisionLabel} (${report.decision})`);
  lines.push(`➡️ التوصية: ${report.recommendation}`);
  lines.push("");
  lines.push("⚠️ هذه تجربة جمع اهتمام فقط — لا توجد مدفوعات ولا ضمانات دخل.");
  return lines.join("\n");
}

export async function loadValidationRows(
  executor: SqlExecutor,
): Promise<{ events: ValidationEventRow[]; leads: ValidationLeadRow[] }> {
  const eventRows = await executor(
    "SELECT event_name, source, page, metadata_json, created_at FROM validation_events ORDER BY id ASC",
  );
  const leadRows = await executor(
    "SELECT lead_type, status, source, channel_username, answers_json, created_at FROM validation_leads ORDER BY id ASC",
  );

  const events: ValidationEventRow[] = eventRows.map((row) => ({
    eventName: String(row.event_name ?? ""),
    source: asStringOrNull(row.source),
    page: asStringOrNull(row.page),
    metadata: parseJsonObject(row.metadata_json),
    createdAt: String(row.created_at ?? ""),
  }));
  const leads: ValidationLeadRow[] = leadRows.map((row) => ({
    leadType: String(row.lead_type ?? ""),
    status: String(row.status ?? "new"),
    source: asStringOrNull(row.source),
    channelUsername: asStringOrNull(row.channel_username),
    answers: parseJsonObject(row.answers_json),
    createdAt: String(row.created_at ?? ""),
  }));
  return { events, leads };
}

export async function loadValidationRowsFromSqlite(sqlitePath: string): Promise<{
  events: ValidationEventRow[];
  leads: ValidationLeadRow[];
}> {
  if (!existsSync(sqlitePath)) throw new Error(`SQLite file not found: ${sqlitePath}`);
  const raw = new DatabaseSync(sqlitePath);
  try {
    const executor: SqlExecutor = async (sql) => {
      return raw.prepare(sql).all() as unknown as Record<string, unknown>[];
    };
    return await loadValidationRows(executor);
  } finally {
    raw.close();
  }
}

export class ValidationReportArgumentError extends Error {}

export interface ValidationReportCliOptions {
  dbName: string;
  remote: boolean;
  sqlitePath: string | null;
  windowDays: number;
  json: boolean;
  now: Date;
}

function printHelp(): void {
  console.log(`ChannelScope — تقرير تجربة التحقق المزدوجة (Day 6)

Usage:
  node scripts/validation-report.ts [options]

Reads validation_events + validation_leads (no message content) and reports
funnel metrics, threshold pass/fail and a deterministic decision for the
10-day dual validation of:
  • /ads/      verified sponsorship marketplace (advertiser leads)
  • /monetize/ USDT subscription SaaS for channel owners

Options:
  --db <name>         D1 database name/binding (default: channelscope-db)
  --remote            Read remote D1 (default: local D1 via Wrangler)
  --sqlite <path>     Read a plain SQLite file instead of Wrangler (offline/tests)
  --days <n>          Reporting window in days (default: 10)
  --json              Print machine-readable JSON instead of Arabic text
  --now <iso>         Override current time for deterministic reports
  -h, --help          Show this help

Exit codes: 0 = report generated, 1 = failure, 2 = invalid arguments.
`);
}

export function parseValidationReportCliOptions(args: string[]): ValidationReportCliOptions | null {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args,
      allowPositionals: false,
      options: {
        db: { type: "string" },
        remote: { type: "boolean" },
        sqlite: { type: "string" },
        days: { type: "string" },
        json: { type: "boolean" },
        now: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new ValidationReportArgumentError(errorMessage(error));
  }
  if (parsedArgs.values.help) return null;

  const daysRaw = parsedArgs.values.days?.trim();
  let windowDays = TRIAL_WINDOW_DAYS;
  if (daysRaw !== undefined) {
    if (!/^\d+$/.test(daysRaw) || Number(daysRaw) < 1 || Number(daysRaw) > 365) {
      throw new ValidationReportArgumentError("--days must be an integer between 1 and 365");
    }
    windowDays = Number(daysRaw);
  }

  let now = new Date();
  if (parsedArgs.values.now !== undefined) {
    const parsedMs = Date.parse(parsedArgs.values.now);
    if (!Number.isFinite(parsedMs)) throw new ValidationReportArgumentError("--now must be a valid ISO timestamp");
    now = new Date(parsedMs);
  }

  const sqliteRaw = parsedArgs.values.sqlite?.trim();
  return {
    dbName: parsedArgs.values.db?.trim() || "channelscope-db",
    remote: parsedArgs.values.remote === true,
    sqlitePath: sqliteRaw ? path.resolve(process.cwd(), sqliteRaw) : null,
    windowDays,
    json: parsedArgs.values.json === true,
    now,
  };
}

async function main(): Promise<number> {
  let options: ValidationReportCliOptions | null;
  try {
    options = parseValidationReportCliOptions(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ValidationReportArgumentError) {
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
    let rows: { events: ValidationEventRow[]; leads: ValidationLeadRow[] };
    if (options.sqlitePath) {
      rows = await loadValidationRowsFromSqlite(options.sqlitePath);
    } else {
      const executor = createWranglerSqlExecutor({ dbName: options.dbName, remote: options.remote });
      rows = await loadValidationRows(executor);
    }
    const report = summarizeValidation(rows.events, rows.leads, {
      now: options.now,
      windowDays: options.windowDays,
    });
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatValidationReport(report));
    }
    return 0;
  } catch (error) {
    console.error(`Validation report FAILED: ${errorMessage(error)}`);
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
      console.error("Validation report fatal error:", errorMessage(error));
      process.exitCode = 1;
    });
}
