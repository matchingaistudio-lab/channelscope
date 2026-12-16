import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { HDNodeWallet } from "ethers";
import {
  assertWatchOnlyXpub,
  deriveBep20Addresses,
  formatUsdt,
  readUsdtBalance,
  shortenXpub,
} from "./bep20.ts";

function readTestXpub(): string {
  const envExample = readFileSync(path.join(import.meta.dirname, "..", ".env.example"), "utf8");
  const match = envExample.match(/^BEP20_XPUB=(xpub[1-9A-HJ-NP-Za-km-z]+)\s*$/m);
  assert.ok(match, "BEP20_XPUB test xpub must exist in .env.example");
  return match[1];
}

test("test xpub from .env.example is an xpub only and derived addresses match m/44'/60'/0'/0/i", () => {
  const xpub = readTestXpub();
  assert.match(xpub, /^xpub/);
  assert.ok(!xpub.startsWith("xprv"));

  const result = deriveBep20Addresses(xpub, 3);
  assert.equal(result.depth, 3);
  assert.equal(result.derivationMode, "account-xpub(depth-3)");
  assert.deepEqual(
    result.addresses.map((item) => item.address),
    [
      "0x4706cC43154d3E8316EB910d010113ea45FE03A1",
      "0x2e73989BfEF41d266F218D0032a10b8bA7d3a42B",
      "0x92EF2192E067bd272d283858cDb6986406AbB164",
    ],
  );
  assert.deepEqual(
    result.addresses.map((item) => item.fullPath),
    ["m/44'/60'/0'/0/0", "m/44'/60'/0'/0/1", "m/44'/60'/0'/0/2"],
  );
  assert.deepEqual(
    result.addresses.map((item) => item.relativePath),
    ["0/0", "0/1", "0/2"],
  );
});

test("depth-4 change xpub derives the same addresses as depth-3 account xpub", () => {
  const accountXpub = readTestXpub();
  const account = HDNodeWallet.fromExtendedKey(accountXpub);
  const changeXpub = account.derivePath("0").extendedKey;

  const fromAccount = deriveBep20Addresses(accountXpub, 3);
  const fromChange = deriveBep20Addresses(changeXpub, 3);

  assert.equal(fromChange.depth, 4);
  assert.equal(fromChange.derivationMode, "change-xpub(depth-4)");
  assert.deepEqual(
    fromChange.addresses.map((item) => item.address),
    fromAccount.addresses.map((item) => item.address),
  );
  assert.deepEqual(
    fromChange.addresses.map((item) => item.relativePath),
    ["0", "1", "2"],
  );
});

test("private key material and non-mainnet extended public keys are rejected without processing", () => {
  assert.throws(() => assertWatchOnlyXpub("xprvFAKE"), /Refusing extended PRIVATE key/);
  assert.throws(() => assertWatchOnlyXpub("tpubFAKE"), /Only a mainnet xpub/);
  assert.throws(() => assertWatchOnlyXpub("not-an-xpub"), /Invalid xpub format/);
  assert.throws(() => deriveBep20Addresses("not-an-xpub", 1), /Invalid xpub format/);
});

test("tampered xpub checksum is rejected", () => {
  const xpub = readTestXpub();
  const lastChar = xpub.at(-1);
  const replacement = lastChar === "1" ? "2" : "1";
  const tampered = `${xpub.slice(0, -1)}${replacement}`;
  assert.throws(() => deriveBep20Addresses(tampered, 1), /Invalid xpub/);
});

test("master xpub at depth 0 is rejected because hardened BEP20 path cannot be derived", () => {
  const masterXpub =
    "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8";
  assert.throws(() => deriveBep20Addresses(masterXpub, 1), /Unsupported xpub depth 0/);
});

test("address count bounds are enforced", () => {
  const xpub = readTestXpub();
  assert.throws(() => deriveBep20Addresses(xpub, 0), /between 1 and 20/);
  assert.throws(() => deriveBep20Addresses(xpub, 21), /between 1 and 20/);
  assert.throws(() => deriveBep20Addresses(xpub, 1.5), /between 1 and 20/);
});

test("USDT formatting uses 18 decimals via BigInt-safe formatting", () => {
  assert.equal(formatUsdt(0n), "0.0");
  assert.equal(formatUsdt(10_000_000_000_000_000_000n), "10.0");
  assert.equal(formatUsdt(11_000_000_000_000_000_000n), "11.0");
  assert.equal(formatUsdt(1_234_567_890_123_456_789n), "1.234567890123456789");
  assert.equal(1_234_567_890_123_456_789n + 1n, 1_234_567_890_123_456_790n);
});

test("xpub shortening does not reveal the full key", () => {
  const xpub = readTestXpub();
  const short = shortenXpub(xpub);
  assert.ok(short.length < xpub.length);
  assert.match(short, /^xpub.+…/);
});

test("readUsdtBalance is exported as a read-only helper", () => {
  assert.equal(typeof readUsdtBalance, "function");
});

test("xpub:check validates stdin xpub, prints derived addresses and never echoes the full key", () => {
  const xpub = readTestXpub();
  const script = path.join(import.meta.dirname, "check-xpub.ts");
  const ok = spawnSync(process.execPath, [script], { input: xpub, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /VALID watch-only xpub/);
  assert.match(ok.stdout, /depth: 3/);
  assert.match(ok.stdout, /m\/44'\/60'\/0'\/0\/0/);
  assert.ok(!ok.stdout.includes(xpub));
  assert.ok(!ok.stderr.includes(xpub));

  const badInput = "xprv9s21ZrQH143K3FakePrivateKeyShouldBeRejected";
  const rejected = spawnSync(process.execPath, [script], { input: badInput, encoding: "utf8" });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /INVALID xpub/);
  assert.match(rejected.stderr, /Refusing extended PRIVATE key material/);
  assert.ok(!rejected.stderr.includes(badInput));
});
