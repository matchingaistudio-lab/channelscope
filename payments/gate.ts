import { parseArgs } from "node:util";
import {
  BSC_CHAIN_ID,
  DEFAULT_BSC_RPC_URLS,
  USDT_BEP20_ADDRESS,
  connectBsc,
  deriveBep20Addresses,
  formatUsdt,
  readUsdtBalance,
  redactRpcUrl,
  shortenXpub,
  verifyOfficialUsdtContract,
} from "./bep20.ts";

class CliError extends Error {}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseIntegerOption(raw: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new CliError(`--${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliError(`--${name} must be between ${min} and ${max}`);
  }
  return value;
}

function printHelp(): void {
  console.log(`ChannelScope Payment Gate (Day 1) — BEP20 watch-only derivation + USDT balance read

Usage:
  node --env-file-if-exists=.env payments/gate.ts [options]

Options:
  --xpub <xpub>        Watch-only extended public key (or env BEP20_XPUB)
  --count <n>          Number of addresses to derive, 1..20 (default: 5)
  --rpc <url>          BSC RPC endpoint; repeatable (or env BSC_RPC_URLS=a,b,c)
  --timeout-ms <ms>    Per-RPC-request timeout (default: 12000)
  -h, --help           Show this help

What it checks:
  1. Rejects xprv/private-key material and non-mainnet/unsupported extended keys.
  2. Derives BEP20 addresses from the xpub at m/44'/60'/0'/0/i (watch-only).
  3. Connects to BSC mainnet (chainId 56) using free public RPC endpoints.
  4. Verifies the official USDT BEP20 contract (bytecode + decimals() == 18).
  5. Reads balanceOf(address) for every derived address and keeps raw amounts as BigInt.

This gate is READ-ONLY: it never signs, never requests a seed/private key, and does not credit accounts.
Test xpub: copy .env.example to .env. Its seed was discarded; never send funds to its addresses.
`);
}

async function main(): Promise<number> {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: false,
      options: {
        xpub: { type: "string" },
        count: { type: "string" },
        rpc: { type: "string", multiple: true },
        "timeout-ms": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    console.error(`Argument error: ${describeError(error)}`);
    console.error("Run with --help for usage.");
    return 2;
  }

  const { values } = parsedArgs;
  if (values.help) {
    printHelp();
    return 0;
  }

  try {
    const xpub = values.xpub ?? process.env.BEP20_XPUB;
    if (!xpub || !xpub.trim()) {
      throw new CliError(
        "No xpub provided. Copy .env.example to .env (test xpub), or set BEP20_XPUB, or pass --xpub <xpub>.",
      );
    }

    const count = parseIntegerOption(values.count, 5, "count", 1, 20);
    const timeoutMs = parseIntegerOption(values["timeout-ms"], 12_000, "timeout-ms", 1000, 60_000);

    let rpcUrls: string[];
    if (values.rpc && values.rpc.length > 0) {
      rpcUrls = values.rpc;
    } else if (process.env.BSC_RPC_URLS && process.env.BSC_RPC_URLS.trim()) {
      rpcUrls = process.env.BSC_RPC_URLS.split(",").map((url) => url.trim()).filter(Boolean);
    } else {
      rpcUrls = [...DEFAULT_BSC_RPC_URLS];
    }
    if (rpcUrls.length === 0) throw new CliError("No BSC RPC URLs configured");

    console.log("ChannelScope — Payment Gate (Day 1)");
    console.log(`Generated (UTC): ${new Date().toISOString()}`);
    console.log("Mode: watch-only (xpub only; no seed/private key is read, stored, or derived into a signer)");
    console.log("");

    const derivation = deriveBep20Addresses(xpub, count);
    console.log(`xpub: ${shortenXpub(derivation.xpub)} (depth ${derivation.depth}, ${derivation.derivationMode})`);
    console.log(`Path: m/44'/60'/0'/0/i  →  relative from xpub: ${derivation.addresses[0]?.relativePath.replace(/\d+$/, "i")}`);
    console.log(`Addresses derived: ${derivation.addresses.length}`);
    console.log("");

    const connection = await connectBsc(rpcUrls, timeoutMs);
    console.log(`Network: BNB Smart Chain mainnet (chainId ${BSC_CHAIN_ID.toString()}) via ${connection.host}`);
    console.log(`Latest block: ${connection.latestBlock.toString()}`);
    console.log("");

    const token = await verifyOfficialUsdtContract(connection.url, timeoutMs);
    const symbolLabel = token.symbol ? ` (symbol: ${token.symbol})` : "";
    const nameLabel = token.name ? `, name: ${token.name}` : "";
    console.log("Official USDT BEP20 contract verified on-chain:");
    console.log(`  address:  ${token.address}`);
    console.log(`  chainId:  ${token.chainId.toString()}${symbolLabel}${nameLabel}`);
    console.log(`  bytecode: ${token.codeBytes} bytes (non-empty)`);
    console.log(`  decimals: ${token.decimals.toString()} (BigInt, matches expected 18)`);
    console.log("");

    const rows: Array<{ index: number; relativePath: string; address: string; raw: bigint; formatted: string }> = [];
    let totalRaw = 0n;

    for (const item of derivation.addresses) {
      const raw = await readUsdtBalance(connection.url, item.address, timeoutMs);
      totalRaw += raw;
      rows.push({
        index: item.index,
        relativePath: item.relativePath,
        address: item.address,
        raw,
        formatted: formatUsdt(raw),
      });
    }

    const rawWidth = Math.max("RAW (uint256)".length, ...rows.map((row) => row.raw.toString().length)) + 2;
    console.log(`${"#".padStart(2)}  ${"REL PATH".padEnd(8)}  ${"ADDRESS".padEnd(42)}  ${"RAW (uint256)".padEnd(rawWidth)}  BALANCE (USDT)`);
    console.log(`${"-".repeat(2)}  ${"-".repeat(8)}  ${"-".repeat(42)}  ${"-".repeat(rawWidth)}  ${"-".repeat(15)}`);
    for (const row of rows) {
      console.log(
        `${String(row.index).padStart(2)}  ${row.relativePath.padEnd(8)}  ${row.address.padEnd(42)}  ${row.raw.toString().padEnd(rawWidth)}  ${row.formatted}`,
      );
    }
    console.log(`${"-".repeat(2)}  ${"-".repeat(8)}  ${"-".repeat(42)}  ${"-".repeat(rawWidth)}  ${"-".repeat(15)}`);
    console.log(
      `${"Σ".padStart(2)}  ${"TOTAL".padEnd(8)}  ${"".padEnd(42)}  ${totalRaw.toString().padEnd(rawWidth)}  ${formatUsdt(totalRaw)}`,
    );
    console.log("");
    console.log(`RPC endpoint used: ${redactRpcUrl(connection.url)} (full URL hidden to avoid leaking API keys)`);
    console.log("");
    console.log("VERDICT: PASS — watch-only xpub derivation, BSC chainId 56, official USDT contract verification (decimals 18), and BigInt balance reads all succeeded.");
    console.log("Note: raw uint256 values are authoritative; formatted USDT strings are display-only.");
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`Payment gate error: ${error.message}`);
    } else {
      console.error(`Payment gate FAILED: ${describeError(error)}`);
    }
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error("Payment gate fatal error:", describeError(error));
    process.exitCode = 1;
  });
