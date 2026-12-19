import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  TRIAL_WINDOW_DAYS,
  VALIDATION_THRESHOLDS,
  formatValidationReport,
  summarizeValidation,
  type ValidationEventRow,
  type ValidationLeadRow,
} from "../scripts/validation-report.ts";
import { readSchemaSql } from "./helpers/sqlite-d1.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const NOW = new Date("2026-12-20T12:00:00.000Z");
const RECENT = "2026-12-20T10:00:00.000Z";
const OLD = "2026-11-01T10:00:00.000Z";

function event(eventName: string, source: string | null = null, createdAt = RECENT): ValidationEventRow {
  return { eventName, source, page: null, metadata: null, createdAt };
}

function lead(
  leadType: string,
  status: string,
  answers: Record<string, unknown> = {},
  createdAt = RECENT,
): ValidationLeadRow {
  return { leadType, status, source: null, channelUsername: null, answers, createdAt };
}

function seedEvents(count: number, ...items: Array<[string, string | null]>): ValidationEventRow[] {
  const rows: ValidationEventRow[] = [];
  for (let index = 0; index < count; index += 1) {
    rows.push(event(items[index % items.length][0], items[index % items.length][1]));
  }
  return rows;
}

function passingAdsEvents(): ValidationEventRow[] {
  return [
    ...seedEvents(VALIDATION_THRESHOLDS.ads.visits, ["ads_view", null]),
    ...seedEvents(VALIDATION_THRESHOLDS.ads.botStarts, ["bot_start", "start:ads_channel"]),
  ];
}

function passingAdsLeads(): ValidationLeadRow[] {
  return [
    ...Array.from({ length: VALIDATION_THRESHOLDS.ads.qualifiedLeads }, () =>
      lead("advertiser", "qualified", { qualified: true, budget_id: "100_300" }),
    ),
    ...Array.from({ length: VALIDATION_THRESHOLDS.ads.verifiedClaims }, () => lead("claim", "verified")),
  ];
}

function passingMonetizeEvents(): ValidationEventRow[] {
  return [
    ...seedEvents(VALIDATION_THRESHOLDS.monetize.visits, ["monetize_view", null]),
    ...seedEvents(VALIDATION_THRESHOLDS.monetize.botStarts, ["bot_start", "start:monetize_channel"]),
  ];
}

function passingMonetizeLeads(): ValidationLeadRow[] {
  return Array.from({ length: VALIDATION_THRESHOLDS.monetize.payingOwnerLeads }, () =>
    lead("owner", "qualified", { currently_paid: true, interested: true }),
  );
}

test("validation report: ads-only signal yields ads_winner and counts distinct funnel events", () => {
  const events = [
    ...passingAdsEvents(),
    event("bot_start", "start:ch_alpha"), // channel card open must not count as ads start
    event("cta_click", "home_ads"),
    event("cta_click", "ads_hero"),
    event("claim_verified", "start:claim"),
    event("ads_view", null, OLD), // outside 10-day window
  ];
  const leads = [...passingAdsLeads(), lead("owner", "qualified", { currently_paid: false })];

  const report = summarizeValidation(events, leads, { now: NOW });
  assert.equal(report.windowDays, TRIAL_WINDOW_DAYS);
  assert.equal(report.metrics.adsViews, VALIDATION_THRESHOLDS.ads.visits);
  assert.equal(report.metrics.adsBotStarts, VALIDATION_THRESHOLDS.ads.botStarts);
  assert.equal(report.metrics.adsCtaClicks, 2);
  assert.equal(report.metrics.qualifiedAdvertiserLeads, VALIDATION_THRESHOLDS.ads.qualifiedLeads);
  assert.equal(report.metrics.verifiedClaims, VALIDATION_THRESHOLDS.ads.verifiedClaims);
  assert.equal(report.metrics.payingOwnerLeads, 0);
  assert.equal(report.models.ads.passed, true);
  assert.equal(report.models.monetize.passed, false);
  assert.equal(report.decision, "ads_winner");

  const text = formatValidationReport(report);
  assert.match(text, /تقرير تجربة التحقق المزدوجة/);
  assert.match(text, /سوق الإعلانات الموثّق/);
  assert.match(text, /ads_winner/);
  assert.match(text, /لا توجد مدفوعات/);
});

test("validation report: monetize-only signal yields monetize_winner", () => {
  const report = summarizeValidation(
    [...passingMonetizeEvents(), ...seedEvents(5, ["ads_view", null])],
    [...passingMonetizeLeads(), lead("advertiser", "new", { qualified: false })],
    { now: NOW },
  );
  assert.equal(report.metrics.monetizeViews, VALIDATION_THRESHOLDS.monetize.visits);
  assert.equal(report.metrics.monetizeBotStarts, VALIDATION_THRESHOLDS.monetize.botStarts);
  assert.equal(report.metrics.payingOwnerLeads, VALIDATION_THRESHOLDS.monetize.payingOwnerLeads);
  assert.equal(report.models.monetize.passed, true);
  assert.equal(report.models.ads.passed, false);
  assert.equal(report.decision, "monetize_winner");
});

test("validation report: both passing yields both_validated; low traffic yields inconclusive_distribution", () => {
  const both = summarizeValidation(
    [...passingAdsEvents(), ...passingMonetizeEvents()],
    [...passingAdsLeads(), ...passingMonetizeLeads()],
    { now: NOW },
  );
  assert.equal(both.models.ads.passed, true);
  assert.equal(both.models.monetize.passed, true);
  assert.equal(both.decision, "both_validated");

  const lowTraffic = summarizeValidation(
    seedEvents(30, ["ads_view", null], ["monetize_view", null]),
    [lead("advertiser", "qualified", { qualified: true })],
    { now: NOW },
  );
  assert.equal(lowTraffic.metrics.adsViews + lowTraffic.metrics.monetizeViews, 30);
  assert.equal(lowTraffic.decision, "inconclusive_distribution");

  const highTrafficNoDemand = summarizeValidation(
    seedEvents(120, ["ads_view", null]),
    [lead("advertiser", "new", { qualified: false })],
    { now: NOW },
  );
  assert.equal(highTrafficNoDemand.decision, "neither_validated");

  const oldOnly = summarizeValidation([event("ads_view", null, OLD)], [], { now: NOW });
  assert.equal(oldOnly.metrics.eventsTotal, 0, "events outside the reporting window must not count");
  assert.equal(oldOnly.decision, "inconclusive_distribution");
});

test("CLI validation report reads SQLite offline, prints JSON/text, and fails closed on errors", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "channelscope-validation-"));
  const dbPath = path.join(tempDir, "validation.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(readSchemaSql());

    const insertEvent = raw.prepare(
      "INSERT INTO validation_events (event_name, page, source, created_at) VALUES (?, ?, ?, ?)",
    );
    for (let index = 0; index < 60; index += 1) insertEvent.run("ads_view", "/ads/", "direct", RECENT);
    for (let index = 0; index < 20; index += 1) insertEvent.run("bot_start", null, "start:ads_channel", RECENT);
    for (let index = 0; index < 10; index += 1) insertEvent.run("monetize_view", "/monetize/", "direct", RECENT);

    const insertLead = raw.prepare(
      `INSERT INTO validation_leads
         (lead_type, telegram_user_id, channel_username, status, answers_json, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 4; index += 1) {
      insertLead.run(
        "advertiser",
        1000 + index,
        "alpha_crypto",
        "qualified",
        JSON.stringify({ qualified: true, budget_id: "100_300" }),
        "معلن",
        RECENT,
        RECENT,
      );
    }
    for (let index = 0; index < 2; index += 1) {
      insertLead.run(
        "claim",
        2000 + index,
        "alpha_crypto",
        "verified",
        JSON.stringify({ channel_username: "alpha_crypto", code: "CS-TEST22" }),
        "توثيق",
        RECENT,
        RECENT,
      );
    }
    raw.close();

    const jsonRun = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "validation-report.ts"),
        "--sqlite",
        dbPath,
        "--now",
        NOW.toISOString(),
        "--json",
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const report = JSON.parse(jsonRun.stdout) as {
      decision: string;
      windowDays: number;
      metrics: { adsViews: number; qualifiedAdvertiserLeads: number; verifiedClaims: number };
    };
    assert.equal(report.decision, "ads_winner");
    assert.equal(report.windowDays, 10);
    assert.equal(report.metrics.adsViews, 60);
    assert.equal(report.metrics.qualifiedAdvertiserLeads, 4);
    assert.equal(report.metrics.verifiedClaims, 2);

    const textRun = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "validation-report.ts"), "--sqlite", dbPath, "--now", NOW.toISOString()],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(textRun.status, 0, textRun.stderr);
    assert.match(textRun.stdout, /سوق الإعلانات الموثّق/);
    assert.match(textRun.stdout, /ads_winner/);

    const missing = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "validation-report.ts"), "--sqlite", path.join(tempDir, "missing.sqlite")],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /SQLite file not found/);

    const badDays = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "validation-report.ts"), "--sqlite", dbPath, "--days", "0"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(badDays.status, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
