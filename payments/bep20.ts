import {
  HDNodeWallet,
  Interface,
  dataSlice,
  decodeBase58,
  formatUnits,
  getAddress,
  hexlify,
  sha256,
  toBeArray,
} from "ethers";

/**
 * ChannelScope — BEP20 watch-only helpers (Day 1 payment gate).
 *
 * Security invariants:
 * - Only an xpub is accepted. No seed, mnemonic or private key is ever accepted,
 *   stored, logged or derived into a signer.
 * - USDT on BSC uses 18 decimals. All token amounts stay BigInt until display.
 * - The official contract address is verified on-chain (code + decimals + chainId)
 *   before balances are trusted.
 */

export const BSC_CHAIN_ID = 56n;

/** Official USDT (Binance-Peg BSC-USD) contract on BNB Smart Chain. */
export const USDT_BEP20_ADDRESS = getAddress("0x55d398326f99059ff775485246999027b3197955");
export const USDT_BEP20_DECIMALS = 18n;

export const DEFAULT_BSC_RPC_URLS: readonly string[] = [
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.defibit.io",
  "https://bsc-rpc.publicnode.com",
  "https://1rpc.io/bnb",
];

const ERC20_INTERFACE = new Interface([
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
]);

const XPUB_RE = /^xpub[1-9A-HJ-NP-Za-km-z]{100,120}$/;
const EXTENDED_PRIVATE_PREFIX_RE = /^(xprv|tprv|yprv|zprv|vprv|uprv)/;
const OTHER_PUBLIC_PREFIX_RE = /^(tpub|ypub|zpub|vpub|upub)/;

export interface DerivedAddress {
  index: number;
  /** Relative path from the supplied xpub (e.g. "0/3" or "3"). */
  relativePath: string;
  /** Standard BEP20 path: m/44'/60'/0'/0/index. */
  fullPath: string;
  address: string;
}

export interface DerivationResult {
  xpub: string;
  depth: number;
  derivationMode: "account-xpub(depth-3)" | "change-xpub(depth-4)";
  addresses: DerivedAddress[];
}

export interface RpcConnection {
  url: string;
  host: string;
  latestBlock: bigint;
}

export interface TokenMetadata {
  address: string;
  chainId: bigint;
  codeBytes: number;
  name: string | null;
  symbol: string | null;
  decimals: bigint;
}

class RpcError extends Error {}

function hasPrivateKeyMaterial(node: object): boolean {
  const candidate = (node as { privateKey?: unknown }).privateKey;
  return typeof candidate === "string" && candidate.length > 0;
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const code = (cause as { code?: unknown }).code;
    const message = (cause as { message?: unknown }).message;
    if (typeof code === "string" && code) return `${error.message} (${code})`;
    if (typeof message === "string" && message) return `${error.message} (${message})`;
  }
  return error.message;
}

export function redactRpcUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-rpc-url";
  }
}

export function shortenXpub(xpub: string): string {
  const trimmed = xpub.trim();
  if (trimmed.length <= 24) return trimmed;
  return `${trimmed.slice(0, 14)}…${trimmed.slice(-6)}`;
}

export function assertWatchOnlyXpub(xpub: string): string {
  const trimmed = xpub.trim();
  if (!trimmed) throw new Error("xpub is empty");

  if (EXTENDED_PRIVATE_PREFIX_RE.test(trimmed)) {
    throw new Error(
      "Refusing extended PRIVATE key material. Only a watch-only xpub is accepted; never pass xprv/tprv/zprv/yprv/vprv/uprv to this tool.",
    );
  }
  if (OTHER_PUBLIC_PREFIX_RE.test(trimmed)) {
    throw new Error("Only a mainnet xpub is accepted (not tpub/ypub/zpub/vpub/upub). Export the standard xpub from your wallet.");
  }
  if (!XPUB_RE.test(trimmed)) {
    throw new Error("Invalid xpub format. Expected a base58check mainnet xpub (starts with 'xpub').");
  }

  // ethers v6.17 fromExtendedKey() skips the base58check comparison whenever the
  // decoded payload is exactly 82 bytes (the normal case), so we verify the
  // double-SHA256 checksum and version bytes ourselves before handing it over.
  let bytes: Uint8Array;
  try {
    bytes = toBeArray(decodeBase58(trimmed));
  } catch {
    throw new Error("Invalid xpub: base58 decoding failed.");
  }
  if (bytes.length !== 82) {
    throw new Error(`Invalid xpub: decoded payload is ${bytes.length} bytes (expected 82).`);
  }

  const version = hexlify(bytes.slice(0, 4));
  if (version !== "0x0488b21e") {
    throw new Error("Only a mainnet xpub (version 0x0488b21e) is accepted.");
  }

  const payload = bytes.slice(0, 78);
  const checksum = hexlify(bytes.slice(78)).toLowerCase();
  const expectedChecksum = dataSlice(sha256(sha256(payload)), 0, 4).toLowerCase();
  if (checksum !== expectedChecksum) {
    throw new Error("Invalid xpub: checksum mismatch (mistyped or tampered key).");
  }

  return trimmed;
}

interface WatchOnlyRoot {
  xpub: string;
  root: ReturnType<typeof HDNodeWallet.fromExtendedKey>;
  depth: 3 | 4;
  mode: DerivationResult["derivationMode"];
}

function loadWatchOnlyRoot(xpubInput: string): WatchOnlyRoot {
  const xpub = assertWatchOnlyXpub(xpubInput);

  let root: ReturnType<typeof HDNodeWallet.fromExtendedKey>;
  try {
    root = HDNodeWallet.fromExtendedKey(xpub);
  } catch {
    throw new Error("Invalid xpub: extended-key decoding failed.");
  }

  if (hasPrivateKeyMaterial(root)) {
    throw new Error("Internal safety refusal: decoded key contains private key material.");
  }

  let mode: DerivationResult["derivationMode"];
  let depth: 3 | 4;
  if (root.depth === 3) {
    depth = 3;
    mode = "account-xpub(depth-3)";
  } else if (root.depth === 4) {
    depth = 4;
    mode = "change-xpub(depth-4)";
  } else {
    throw new Error(
      `Unsupported xpub depth ${root.depth}. Supply an account xpub at m/44'/60'/0' (depth 3) or an external-chain xpub at m/44'/60'/0'/0 (depth 4). A master xpub cannot derive the hardened path m/44'/60'/0'.`,
    );
  }

  return { xpub, root, depth, mode };
}

function deriveAddressAt(loaded: WatchOnlyRoot, index: number): DerivedAddress {
  if (!Number.isSafeInteger(index) || index < 0 || index > 2_147_483_647) {
    throw new Error("Derivation index must be an integer between 0 and 2147483647");
  }

  const relativePath = loaded.depth === 3 ? `0/${index}` : `${index}`;
  const child = loaded.root.derivePath(relativePath);

  if (hasPrivateKeyMaterial(child)) {
    throw new Error("Internal safety refusal: derived node unexpectedly contains a private key.");
  }

  return {
    index,
    relativePath,
    fullPath: `m/44'/60'/0'/0/${index}`,
    address: getAddress(child.address),
  };
}

/**
 * Derive BEP20 watch-only addresses from an xpub.
 *
 * Path: m/44'/60'/0'/0/i
 * - depth 3 xpub (account level, m/44'/60'/0'): relative path 0/i
 * - depth 4 xpub (external chain, m/44'/60'/0'/0): relative path i
 * Master xpubs cannot derive hardened components (44'/60'/0') and are rejected.
 */
export function deriveBep20Addresses(xpubInput: string, count: number): DerivationResult {
  if (!Number.isSafeInteger(count) || count < 1 || count > 20) {
    throw new Error("Address count must be an integer between 1 and 20");
  }

  const loaded = loadWatchOnlyRoot(xpubInput);
  const addresses: DerivedAddress[] = [];
  for (let index = 0; index < count; index += 1) {
    addresses.push(deriveAddressAt(loaded, index));
  }

  return {
    xpub: loaded.xpub,
    depth: loaded.depth,
    derivationMode: loaded.mode,
    addresses,
  };
}

/**
 * Derive one BEP20 watch-only address at an arbitrary non-hardened index.
 * Used by the bot to allocate a unique, permanent deposit index per user.
 */
export function deriveBep20AddressAt(xpubInput: string, index: number): {
  address: string;
  index: number;
  relativePath: string;
  fullPath: string;
  depth: 3 | 4;
  derivationMode: DerivationResult["derivationMode"];
} {
  const loaded = loadWatchOnlyRoot(xpubInput);
  const derived = deriveAddressAt(loaded, index);
  return {
    ...derived,
    depth: loaded.depth,
    derivationMode: loaded.mode,
  };
}

export async function rpcCall(
  rpcUrl: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
  id = 1,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "ChannelScopePaymentGate/0.2 (read-only BSC monitor)",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new RpcError(`RPC request failed: ${describeError(error)}`);
  }

  if (!response.ok) {
    throw new RpcError(`RPC HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new RpcError("RPC returned a non-JSON response");
  }

  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RpcError("RPC returned an unexpected JSON payload");
  }

  const record = payload as { result?: unknown; error?: unknown };
  if (record.error !== undefined) {
    let message = "JSON-RPC error";
    if (record.error && typeof record.error === "object") {
      const candidate = record.error as { message?: unknown; code?: unknown };
      if (typeof candidate.message === "string" && candidate.message) message = candidate.message;
      else if (typeof candidate.code === "number") message = `JSON-RPC error code ${candidate.code}`;
    }
    throw new RpcError(message);
  }
  if (!("result" in record)) {
    throw new RpcError("JSON-RPC response is missing the result field");
  }
  return record.result;
}

export function requireHexString(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/.test(value)) {
    throw new Error(`${label}: expected a 0x-prefixed hex string`);
  }
  return value;
}

/** Finds the first healthy BSC mainnet RPC endpoint (chainId must be 56). */
export async function connectBsc(
  rpcUrls: readonly string[],
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<RpcConnection> {
  if (rpcUrls.length === 0) throw new Error("No BSC RPC URLs configured");

  const failures: string[] = [];
  for (const rawUrl of rpcUrls) {
    const url = rawUrl.trim();
    if (!url) continue;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      failures.push(`invalid URL: ${redactRpcUrl(url)}`);
      continue;
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      failures.push(`${redactRpcUrl(url)}: unsupported protocol`);
      continue;
    }

    try {
      const chainHex = requireHexString(
        await rpcCall(url, "eth_chainId", [], timeoutMs, 1, fetchImpl),
        "eth_chainId",
      );
      const chainId = BigInt(chainHex);
      if (chainId !== BSC_CHAIN_ID) {
        throw new Error(`wrong network chainId=${chainId.toString()} (expected ${BSC_CHAIN_ID.toString()})`);
      }

      const blockHex = requireHexString(
        await rpcCall(url, "eth_blockNumber", [], timeoutMs, 1, fetchImpl),
        "eth_blockNumber",
      );
      const latestBlock = BigInt(blockHex);
      return { url, host: parsedUrl.host, latestBlock };
    } catch (error) {
      failures.push(`${redactRpcUrl(url)}: ${describeError(error)}`);
    }
  }

  throw new Error(`No healthy BSC RPC endpoint found. Tried: ${failures.join("; ")}`);
}

async function ethCall(
  rpcUrl: string,
  to: string,
  data: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const result = await rpcCall(rpcUrl, "eth_call", [{ to, data }, "latest"], timeoutMs, 1, fetchImpl);
  return requireHexString(result, "eth_call");
}

/**
 * Verifies the official USDT BEP20 contract on BSC:
 * chainId 56 (already checked by connectBsc), non-empty bytecode, decimals() == 18.
 */
export async function verifyOfficialUsdtContract(
  rpcUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenMetadata> {
  const codeHex = requireHexString(
    await rpcCall(rpcUrl, "eth_getCode", [USDT_BEP20_ADDRESS, "latest"], timeoutMs, 1, fetchImpl),
    "eth_getCode",
  );
  const codeBytes = (codeHex.length - 2) / 2;
  if (codeBytes === 0) {
    throw new Error(`No contract bytecode at official USDT address ${USDT_BEP20_ADDRESS} on this RPC`);
  }

  const decimalsHex = await ethCall(
    rpcUrl,
    USDT_BEP20_ADDRESS,
    ERC20_INTERFACE.encodeFunctionData("decimals", []),
    timeoutMs,
    fetchImpl,
  );
  const decimalsDecoded = ERC20_INTERFACE.decodeFunctionResult("decimals", decimalsHex);
  const decimals = decimalsDecoded[0];
  if (typeof decimals !== "bigint") {
    throw new Error("Unexpected decimals() return type from USDT contract");
  }
  if (decimals !== USDT_BEP20_DECIMALS) {
    throw new Error(
      `USDT contract decimals() returned ${decimals.toString()}, expected ${USDT_BEP20_DECIMALS.toString()}. Refusing to read balances from an unexpected contract.`,
    );
  }

  let name: string | null = null;
  let symbol: string | null = null;
  try {
    const nameHex = await ethCall(
      rpcUrl,
      USDT_BEP20_ADDRESS,
      ERC20_INTERFACE.encodeFunctionData("name", []),
      timeoutMs,
      fetchImpl,
    );
    const candidate = ERC20_INTERFACE.decodeFunctionResult("name", nameHex)[0];
    if (typeof candidate === "string") name = candidate;
  } catch {
    name = null; // name() is informational only; contract address + code + decimals are the gate.
  }
  try {
    const symbolHex = await ethCall(
      rpcUrl,
      USDT_BEP20_ADDRESS,
      ERC20_INTERFACE.encodeFunctionData("symbol", []),
      timeoutMs,
      fetchImpl,
    );
    const candidate = ERC20_INTERFACE.decodeFunctionResult("symbol", symbolHex)[0];
    if (typeof candidate === "string") symbol = candidate;
  } catch {
    symbol = null;
  }

  return {
    address: USDT_BEP20_ADDRESS,
    chainId: BSC_CHAIN_ID,
    codeBytes,
    name,
    symbol,
    decimals,
  };
}

/** Reads raw USDT balance (18-decimal uint256) as BigInt. */
export async function readUsdtBalance(rpcUrl: string, address: string, timeoutMs: number): Promise<bigint> {
  const checksummed = getAddress(address);
  const data = ERC20_INTERFACE.encodeFunctionData("balanceOf", [checksummed]);
  const resultHex = await ethCall(rpcUrl, USDT_BEP20_ADDRESS, data, timeoutMs);
  const decoded = ERC20_INTERFACE.decodeFunctionResult("balanceOf", resultHex);
  const value = decoded[0];
  if (typeof value !== "bigint") {
    throw new Error("Unexpected balanceOf() return type");
  }
  return value;
}

/** Display-only conversion from raw uint256 to a decimal string. Never use the output for arithmetic. */
export function formatUsdt(raw: bigint): string {
  return formatUnits(raw, USDT_BEP20_DECIMALS);
}
