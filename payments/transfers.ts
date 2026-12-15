import {
  BSC_CHAIN_ID,
  USDT_BEP20_ADDRESS,
  redactRpcUrl,
  requireHexString,
  rpcCall,
  verifyOfficialUsdtContract,
} from "./bep20.ts";

/**
 * Read-only BSC USDT Transfer log scanner for the deposit monitor (Day 4).
 *
 * - Queries eth_getLogs for the official USDT BEP20 contract only.
 * - Tries multiple free public RPC endpoints with automatic failover.
 * - Verifies chainId 56 + official contract bytecode/decimals on each endpoint.
 * - Only returns transfers with at least MIN_DEPOSIT_CONFIRMATIONS confirmations.
 * - Amounts stay BigInt (raw 18-decimal uint256) throughout.
 */

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const MIN_DEPOSIT_CONFIRMATIONS = 10;
export const DEFAULT_LOOKBACK_BLOCKS = 5000;
export const DEFAULT_LOG_CHUNK_BLOCKS = 1000;

export interface IncomingTransfer {
  txHash: string;
  logIndex: number;
  blockNumber: bigint;
  blockHash: string | null;
  fromAddress: string;
  toAddress: string;
  amountRaw: bigint;
  confirmations: number;
}

export interface IncomingTransferScanOptions {
  rpcUrls: readonly string[];
  addresses: readonly string[];
  startFromBlock?: bigint | null;
  lookbackBlocks?: number;
  logChunkBlocks?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface IncomingTransferScanResult {
  rpcHost: string;
  latestBlock: bigint;
  scannedFromBlock: bigint | null;
  scannedToBlock: bigint;
  nextCursor: bigint | null;
  transfers: IncomingTransfer[];
  failedEndpoints: string[];
}

const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseQuantity(value: unknown, label: string): bigint {
  const hex = requireHexString(value, label);
  if (!/^0x[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`${label}: expected a non-empty hex quantity`);
  }
  return BigInt(hex);
}

function parseHexAddress(value: unknown, label: string): string {
  const hex = requireHexString(value, label);
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) {
    throw new Error(`${label}: expected a 20-byte address`);
  }
  return hex.toLowerCase();
}

function addressTopic(address: string): string {
  const normalized = parseHexAddress(address, "monitored address");
  return `0x${"0".repeat(24)}${normalized.slice(2)}`;
}

function topicAddress(topic: string): string {
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function hexBlock(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function parseTransferLog(
  raw: unknown,
  latestBlock: bigint,
  monitored: ReadonlySet<string>,
): IncomingTransfer | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("eth_getLogs returned a non-object log");
  }
  const log = raw as Record<string, unknown>;
  if (log.removed === true) return null;

  const contract = parseHexAddress(log.address, "log.address");
  if (contract !== USDT_BEP20_ADDRESS.toLowerCase()) return null;

  if (!Array.isArray(log.topics)) throw new Error("log.topics is not an array");
  const topics = log.topics.map((topic, index) => {
    const hex = requireHexString(topic, `log.topics[${index}]`);
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error(`log.topics[${index}]: expected a 32-byte topic`);
    }
    return hex.toLowerCase();
  });
  if (topics.length < 3) return null;
  if (topics[0] !== TRANSFER_TOPIC) return null;

  const fromAddress = topicAddress(topics[1]);
  const toAddress = topicAddress(topics[2]);
  if (fromAddress === ZERO_ADDRESS) return null; // mints are not user deposits
  if (!monitored.has(toAddress)) return null;

  const data = requireHexString(log.data, "log.data");
  if (!/^0x[0-9a-fA-F]{64}$/.test(data)) {
    throw new Error("Transfer log data must be a 32-byte uint256");
  }
  const amountRaw = BigInt(data);
  if (amountRaw <= 0n) return null;

  const blockNumber = parseQuantity(log.blockNumber, "log.blockNumber");
  if (blockNumber > latestBlock) return null;
  const confirmationsBig = latestBlock - blockNumber + 1n;
  if (confirmationsBig < BigInt(MIN_DEPOSIT_CONFIRMATIONS)) return null;
  const confirmations = Number(confirmationsBig);
  if (!Number.isSafeInteger(confirmations)) {
    throw new Error("Confirmation count exceeds safe integer range");
  }

  const txHash = parseHexAddressLikeHash(log.transactionHash);
  const logIndexBig = parseQuantity(log.logIndex, "log.logIndex");
  const logIndex = Number(logIndexBig);
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) {
    throw new Error("log.logIndex exceeds safe integer range");
  }

  const blockHashRaw = log.blockHash;
  const blockHash =
    typeof blockHashRaw === "string" && /^0x[0-9a-fA-F]{64}$/.test(blockHashRaw)
      ? blockHashRaw.toLowerCase()
      : null;

  return {
    txHash,
    logIndex,
    blockNumber,
    blockHash,
    fromAddress,
    toAddress,
    amountRaw,
    confirmations,
  };
}

function parseHexAddressLikeHash(value: unknown): string {
  const hex = requireHexString(value, "log.transactionHash");
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("log.transactionHash: expected a 32-byte hash");
  }
  return hex.toLowerCase();
}

async function scanFromEndpoint(
  url: string,
  options: {
    addresses: string[];
    monitored: ReadonlySet<string>;
    startFromBlock: bigint | null;
    lookbackBlocks: number;
    logChunkBlocks: number;
    timeoutMs: number;
    fetchImpl: typeof fetch;
    failedEndpoints: string[];
  },
): Promise<IncomingTransferScanResult | null> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    options.failedEndpoints.push(`invalid URL: ${redactRpcUrl(url)}`);
    return null;
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    options.failedEndpoints.push(`${redactRpcUrl(url)}: unsupported protocol`);
    return null;
  }

  try {
    const chainHex = requireHexString(
      await rpcCall(url, "eth_chainId", [], options.timeoutMs, 1, options.fetchImpl),
      "eth_chainId",
    );
    const chainId = BigInt(chainHex);
    if (chainId !== BSC_CHAIN_ID) {
      throw new Error(`wrong network chainId=${chainId.toString()} (expected ${BSC_CHAIN_ID.toString()})`);
    }

    // Fail closed on any endpoint where the official USDT bytecode/decimals do not match.
    await verifyOfficialUsdtContract(url, options.timeoutMs, options.fetchImpl);

    const latestBlock = BigInt(
      requireHexString(
        await rpcCall(url, "eth_blockNumber", [], options.timeoutMs, 1, options.fetchImpl),
        "eth_blockNumber",
      ),
    );
    if (latestBlock < 9n) {
      return {
        rpcHost: parsedUrl.host,
        latestBlock,
        scannedFromBlock: null,
        scannedToBlock: latestBlock,
        nextCursor: null,
        transfers: [],
        failedEndpoints: options.failedEndpoints,
      };
    }

    const toBlock = latestBlock - BigInt(MIN_DEPOSIT_CONFIRMATIONS - 1);
    const fromBlock =
      options.startFromBlock !== null
        ? options.startFromBlock
        : toBlock > BigInt(options.lookbackBlocks)
          ? toBlock - BigInt(options.lookbackBlocks) + 1n
          : 0n;

    if (fromBlock > toBlock) {
      return {
        rpcHost: parsedUrl.host,
        latestBlock,
        scannedFromBlock: null,
        scannedToBlock: toBlock,
        nextCursor: toBlock,
        transfers: [],
        failedEndpoints: options.failedEndpoints,
      };
    }

    const paddedTopics = options.addresses.map(addressTopic);
    const transfersByKey = new Map<string, IncomingTransfer>();
    const chunk = BigInt(options.logChunkBlocks);
    const usdtLower = USDT_BEP20_ADDRESS.toLowerCase();

    for (let chunkFrom = fromBlock; chunkFrom <= toBlock; chunkFrom += chunk) {
      const candidateTo = chunkFrom + chunk - 1n;
      const chunkTo = candidateTo > toBlock ? toBlock : candidateTo;
      const result = await rpcCall(
        url,
        "eth_getLogs",
        [
          {
            address: usdtLower,
            fromBlock: hexBlock(chunkFrom),
            toBlock: hexBlock(chunkTo),
            topics: [TRANSFER_TOPIC, null, paddedTopics],
          },
        ],
        options.timeoutMs,
        1,
        options.fetchImpl,
      );
      if (!Array.isArray(result)) {
        throw new Error("eth_getLogs returned a non-array result");
      }
      for (const rawLog of result) {
        const parsed = parseTransferLog(rawLog, latestBlock, options.monitored);
        if (!parsed) continue;
        const key = `${parsed.txHash}:${parsed.logIndex}`;
        if (!transfersByKey.has(key)) transfersByKey.set(key, parsed);
      }
    }

    const transfers = [...transfersByKey.values()].sort((left, right) => {
      if (left.blockNumber !== right.blockNumber) return left.blockNumber < right.blockNumber ? -1 : 1;
      if (left.logIndex !== right.logIndex) return left.logIndex - right.logIndex;
      return left.txHash.localeCompare(right.txHash);
    });

    return {
      rpcHost: parsedUrl.host,
      latestBlock,
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      nextCursor: toBlock,
      transfers,
      failedEndpoints: options.failedEndpoints,
    };
  } catch (error) {
    options.failedEndpoints.push(`${redactRpcUrl(url)}: ${errorMessage(error)}`);
    return null;
  }
}

/**
 * Scans incoming USDT transfers to the monitored addresses using failover across
 * the configured BSC RPC endpoints. Throws only if no endpoint succeeds.
 */
export async function scanIncomingUsdtTransfers(
  options: IncomingTransferScanOptions,
): Promise<IncomingTransferScanResult> {
  const urls = options.rpcUrls.map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0) throw new Error("No BSC RPC URLs configured");

  const addresses = [...new Set(options.addresses.map((address) => parseHexAddress(address, "deposit address")))];
  if (addresses.length === 0) {
    throw new Error("No monitored deposit addresses");
  }
  const monitored = new Set(addresses);

  const timeoutMs = options.timeoutMs ?? 12_000;
  const lookbackBlocks = options.lookbackBlocks ?? DEFAULT_LOOKBACK_BLOCKS;
  const logChunkBlocks = options.logChunkBlocks ?? DEFAULT_LOG_CHUNK_BLOCKS;
  if (!Number.isSafeInteger(lookbackBlocks) || lookbackBlocks < 1) {
    throw new Error("lookbackBlocks must be a positive integer");
  }
  if (!Number.isSafeInteger(logChunkBlocks) || logChunkBlocks < 1) {
    throw new Error("logChunkBlocks must be a positive integer");
  }
  if (options.startFromBlock !== undefined && options.startFromBlock !== null && options.startFromBlock < 0n) {
    throw new Error("startFromBlock must be non-negative");
  }

  const failedEndpoints: string[] = [];
  for (const url of urls) {
    const result = await scanFromEndpoint(url, {
      addresses,
      monitored,
      startFromBlock: options.startFromBlock ?? null,
      lookbackBlocks,
      logChunkBlocks,
      timeoutMs,
      fetchImpl: options.fetchImpl ?? fetch,
      failedEndpoints,
    });
    if (result) return result;
  }

  throw new Error(`No healthy BSC RPC endpoint found. Tried: ${failedEndpoints.join("; ")}`);
}
