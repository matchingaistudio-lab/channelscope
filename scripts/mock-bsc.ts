import http from "node:http";
import { USDT_BEP20_ADDRESS } from "../payments/bep20.ts";
import { TRANSFER_TOPIC } from "../payments/transfers.ts";

/**
 * Dev-only mock of a BSC mainnet JSON-RPC endpoint for the Day 4 deposit monitor.
 * Binds 127.0.0.1 only. Never deploy or expose this server; it has no auth.
 *
 * Simulates chainId 56, the official USDT contract (bytecode + decimals() == 18),
 * and finalized Transfer logs. Use POST /__mock/transfer to add a finalized deposit:
 *   { "to": "0x...", "amount": "11", "logIndex": 0 }
 */

const port = Number(process.env.MOCK_BSC_PORT ?? "8789");
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  console.error("MOCK_BSC_PORT must be a valid TCP port");
  process.exit(1);
}

const USDT_UNIT = 1_000_000_000_000_000_000n;
const ZERO_TOPIC_PREFIX = "0".repeat(24);
const TX_ZERO_PAD = 64;

interface MockLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  logIndex: string;
  removed: boolean;
}

let latestBlock = 1000n;
let nextTransferNonce = 1;
const logs: MockLog[] = [];

function jsonRpcResult(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: unknown, message: string, code = -32000): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function normalizeAddress(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${label} must be a 0x-prefixed 20-byte address`);
  }
  return value.toLowerCase();
}

/** Parses a human USDT string (e.g. "11" or "5.5") into an 18-decimal BigInt. */
function parseUsdtAmount(value: unknown): bigint {
  if (typeof value !== "string" || !/^\d+(?:\.\d{1,18})?$/.test(value.trim())) {
    throw new Error("amount must be a positive decimal string with at most 18 fraction digits");
  }
  const trimmed = value.trim();
  const [wholePart, fractionPart = ""] = trimmed.split(".");
  const raw = BigInt(wholePart) * USDT_UNIT + BigInt(fractionPart.padEnd(18, "0") || "0");
  if (raw <= 0n) throw new Error("amount must be greater than zero");
  return raw;
}

function padAddressTopic(address: string): string {
  return `0x${ZERO_TOPIC_PREFIX}${address.slice(2)}`;
}

function handleRpc(body: Record<string, unknown>): string {
  const id = body.id ?? 1;
  const method = typeof body.method === "string" ? body.method : "";
  const params = Array.isArray(body.params) ? body.params : [];

  if (method === "eth_chainId") return jsonRpcResult(id, "0x38");
  if (method === "eth_blockNumber") return jsonRpcResult(id, `0x${latestBlock.toString(16)}`);
  if (method === "eth_getCode") return jsonRpcResult(id, "0x6080604052");
  if (method === "eth_call") {
    const call = (params[0] ?? {}) as { data?: unknown };
    const data = typeof call.data === "string" ? call.data.toLowerCase() : "";
    if (data.startsWith("0x313ce567")) {
      // decimals() == 18
      return jsonRpcResult(id, `0x${(18n).toString(16).padStart(64, "0")}`);
    }
    // name()/symbol() are informational in verifyOfficialUsdtContract; failing them is fine.
    return jsonRpcError(id, "mock does not implement this call");
  }
  if (method === "eth_getLogs") {
    const filter = (params[0] ?? {}) as {
      address?: string;
      fromBlock?: string;
      toBlock?: string;
      topics?: unknown[];
    };
    const from = filter.fromBlock ? BigInt(filter.fromBlock) : 0n;
    const to = filter.toBlock ? BigInt(filter.toBlock) : latestBlock;
    const addressFilter = typeof filter.address === "string" ? filter.address.toLowerCase() : null;
    const toTopicFilter =
      Array.isArray(filter.topics) && Array.isArray(filter.topics[2])
        ? new Set(filter.topics[2].map((topic) => String(topic).toLowerCase()))
        : null;

    const filtered = logs.filter((log) => {
      if (addressFilter && log.address.toLowerCase() !== addressFilter) return false;
      const block = BigInt(log.blockNumber);
      if (block < from || block > to) return false;
      if (toTopicFilter && !toTopicFilter.has(log.topics[2].toLowerCase())) return false;
      return true;
    });
    return jsonRpcResult(id, filtered);
  }

  return jsonRpcError(id, `unsupported method ${method}`, -32601);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

  if (req.method === "GET" && url.pathname === "/") {
    sendJson(res, 200, {
      ok: true,
      service: "mock-bsc",
      chainId: 56,
      latestBlock: latestBlock.toString(),
      logs: logs.length,
      hint: "POST JSON-RPC to / ; POST /__mock/transfer { to, amount, logIndex? }",
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/__mock/transfer") {
    try {
      const raw = await readBody(req);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("body must be a JSON object");
      }
      const input = parsed as Record<string, unknown>;
      const to = normalizeAddress(input.to, "to");
      const amountRaw = parseUsdtAmount(input.amount);
      const logIndex =
        input.logIndex === undefined ? 0 : typeof input.logIndex === "number" ? input.logIndex : -1;
      if (!Number.isSafeInteger(logIndex) || logIndex < 0) {
        throw new Error("logIndex must be a non-negative integer");
      }
      const txHashInput =
        typeof input.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(input.txHash)
          ? input.txHash.toLowerCase()
          : `0x${(nextTransferNonce++).toString(16).padStart(TX_ZERO_PAD, "0")}`;

      // Advance past the previous finalized cursor; place the log at exactly 10 confirmations.
      latestBlock += 20n;
      const blockNumber = latestBlock - 9n;
      const log: MockLog = {
        address: USDT_BEP20_ADDRESS.toLowerCase(),
        topics: [
          TRANSFER_TOPIC,
          padAddressTopic(`0x${"1".repeat(40)}`),
          padAddressTopic(to),
        ],
        data: `0x${amountRaw.toString(16).padStart(64, "0")}`,
        blockNumber: `0x${blockNumber.toString(16)}`,
        blockHash: `0x${"c".repeat(64)}`,
        transactionHash: txHashInput,
        logIndex: `0x${logIndex.toString(16)}`,
        removed: false,
      };
      logs.push(log);
      console.log(
        `[mock-bsc] finalized transfer ${amountRaw.toString()} raw -> ${to} at block ${blockNumber.toString()} (tx ${txHashInput}, logIndex ${logIndex})`,
      );
      sendJson(res, 200, {
        ok: true,
        to,
        amountRaw: amountRaw.toString(),
        txHash: txHashInput,
        logIndex,
        blockNumber: blockNumber.toString(),
        latestBlock: latestBlock.toString(),
        confirmations: 10,
      });
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (req.method !== "POST" || url.pathname !== "/") {
    sendJson(res, 404, { ok: false, description: "Not Found" });
    return;
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid JSON-RPC body");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    sendJson(res, 400, jsonRpcError(null, "invalid JSON"));
    return;
  }

  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(handleRpc(body));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Mock BSC RPC listening on http://127.0.0.1:${port} (dev only, chainId 56)`);
  console.log("Set BSC_RPC_URLS=http://127.0.0.1:8789 and DEPOSIT_LOOKBACK_BLOCKS=100 in worker/.dev.vars.");
  console.log("Add a finalized 11 USDT transfer: POST /__mock/transfer {\"to\":\"0x...\",\"amount\":\"11\"}");
});
