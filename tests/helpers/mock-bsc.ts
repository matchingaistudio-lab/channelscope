import { USDT_BEP20_ADDRESS } from "../../payments/bep20.ts";
import { TRANSFER_TOPIC } from "../../payments/transfers.ts";

/** In-memory BSC JSON-RPC mock for monitor tests (eth_chainId, USDT checks, eth_getLogs). */

export interface MockBscState {
  latestBlock: bigint;
  logs: Record<string, unknown>[];
  chainId?: bigint;
  httpStatus?: number;
  codeHex?: string;
  decimals?: bigint;
  /** When true, eth_getLogs ignores fromBlock/toBlock/topics (used to test client-side confirmation checks). */
  ignoreLogFilter?: boolean;
}

export interface MockRpcCall {
  url: string;
  method: string;
  params: unknown[];
}

export function padTopicAddress(address: string): string {
  const lower = address.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(lower)) throw new Error(`Invalid address: ${address}`);
  return `0x${"0".repeat(24)}${lower.slice(2)}`;
}

export interface TransferLogInput {
  txHash: string;
  logIndex: number;
  blockNumber: bigint;
  to: string;
  amountRaw: bigint;
  from?: string;
  contract?: string;
  removed?: boolean;
}

export function makeTransferLog(input: TransferLogInput): Record<string, unknown> {
  const from = (input.from ?? `0x${"1".repeat(40)}`).toLowerCase();
  const amountHex = input.amountRaw.toString(16).padStart(64, "0");
  return {
    address: input.contract ?? USDT_BEP20_ADDRESS,
    topics: [TRANSFER_TOPIC, padTopicAddress(from), padTopicAddress(input.to)],
    data: `0x${amountHex}`,
    blockNumber: `0x${input.blockNumber.toString(16)}`,
    blockHash: `0x${"c".repeat(64)}`,
    transactionHash: input.txHash.toLowerCase(),
    logIndex: `0x${input.logIndex.toString(16)}`,
    removed: input.removed ?? false,
  };
}

function abiEncodeUint(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function jsonRpcResult(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function jsonRpcError(id: unknown, message: string, code = -32000): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export function createMockBscFetch(state: MockBscState): {
  fetchImpl: typeof fetch;
  calls: MockRpcCall[];
} {
  const calls: MockRpcCall[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (state.httpStatus !== undefined && state.httpStatus !== 200) {
      return new Response("mock RPC unavailable", { status: state.httpStatus });
    }

    let method = "";
    let params: unknown[] = [];
    let id: unknown = 1;
    try {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: unknown;
        method?: unknown;
        params?: unknown;
      };
      id = body.id ?? 1;
      method = typeof body.method === "string" ? body.method : "";
      params = Array.isArray(body.params) ? body.params : [];
    } catch {
      return jsonRpcError(id, "invalid JSON");
    }
    calls.push({ url, method, params });

    const chainId = state.chainId ?? 56n;
    if (method === "eth_chainId") return jsonRpcResult(id, `0x${chainId.toString(16)}`);
    if (chainId !== 56n) return jsonRpcError(id, "wrong network mock");

    if (method === "eth_blockNumber") return jsonRpcResult(id, `0x${state.latestBlock.toString(16)}`);
    if (method === "eth_getCode") return jsonRpcResult(id, state.codeHex ?? "0x6080604052");
    if (method === "eth_call") {
      const call = (params[0] ?? {}) as { data?: unknown; to?: unknown };
      const data = typeof call.data === "string" ? call.data.toLowerCase() : "";
      if (data.startsWith("0x313ce567")) {
        return jsonRpcResult(id, abiEncodeUint(state.decimals ?? 18n));
      }
      // name()/symbol() are informational only in verifyOfficialUsdtContract.
      return jsonRpcError(id, "mock does not implement this call");
    }
    if (method === "eth_getLogs") {
      const filter = (params[0] ?? {}) as {
        address?: string;
        fromBlock?: string;
        toBlock?: string;
        topics?: unknown[];
      };
      if (state.ignoreLogFilter) return jsonRpcResult(id, state.logs);

      const from = filter.fromBlock ? BigInt(filter.fromBlock) : 0n;
      const to = filter.toBlock ? BigInt(filter.toBlock) : state.latestBlock;
      const toTopicFilter = Array.isArray(filter.topics) && Array.isArray(filter.topics[2])
        ? new Set(filter.topics[2].map((topic) => String(topic).toLowerCase()))
        : null;
      const addressFilter = typeof filter.address === "string" ? filter.address.toLowerCase() : null;

      const filtered = state.logs.filter((log) => {
        if (addressFilter && String(log.address ?? "").toLowerCase() !== addressFilter) return false;
        const block = BigInt(String(log.blockNumber ?? "0x0"));
        if (block < from || block > to) return false;
        if (toTopicFilter) {
          const topics = Array.isArray(log.topics) ? log.topics : [];
          if (!toTopicFilter.has(String(topics[2] ?? "").toLowerCase())) return false;
        }
        return true;
      });
      return jsonRpcResult(id, filtered);
    }

    return jsonRpcError(id, `unsupported method ${method}`, -32601);
  }) as typeof fetch;

  return { fetchImpl, calls };
}
