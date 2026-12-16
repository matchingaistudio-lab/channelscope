import { deriveBep20Addresses, shortenXpub } from "./bep20.ts";

/**
 * Local xpub preflight for enabling Pro.
 *
 * Reads a watch-only xpub from stdin (never argv, so it stays out of shell
 * history and process listings), validates it with the same Fail-Closed rules
 * as the payment monitor, and prints only a shortened fingerprint plus the
 * first derived BEP20 deposit addresses. It never prints or stores the full
 * xpub and never asks for a seed phrase or private key.
 */

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stderr.write(
      "Paste the watch-only xpub (depth 3 account xpub or depth 4 external-chain xpub), then press Enter (Ctrl+Z / Ctrl+D):\n",
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

try {
  const xpub = await readStdin();
  if (!xpub) throw new Error("No xpub received on stdin. Pipe or paste a watch-only xpub.");
  if (/\s/.test(xpub)) throw new Error("Expected a single xpub without whitespace.");

  const result = deriveBep20Addresses(xpub, 3);
  console.log("VALID watch-only xpub");
  console.log(`fingerprint: ${shortenXpub(result.xpub)}`);
  console.log(`depth: ${result.depth}`);
  console.log(`mode: ${result.derivationMode}`);
  console.log("BEP20 path: m/44'/60'/0'/0/i");
  for (const item of result.addresses) {
    console.log(`address[${item.index}]: ${item.address} (${item.fullPath})`);
  }
  console.log("Next: set Worker secret BEP20_XPUB; never store or send a seed phrase or private key.");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`INVALID xpub: ${message}`);
  process.exitCode = 1;
}
