import http from "node:http";

/**
 * Dev-only mock of the Telegram Bot API (sendMessage + answerCallbackQuery).
 * Binds 127.0.0.1 only. Never deploy or expose this server; it has no auth.
 */

const port = Number(process.env.MOCK_TELEGRAM_PORT ?? "8788");
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  console.error("MOCK_TELEGRAM_PORT must be a valid TCP port");
  process.exit(1);
}

let nextMessageId = 1;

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, service: "mock-telegram", hint: "POST /bot<token>/<method>" }));
    return;
  }

  const match = url.pathname.match(/^\/bot[^/]+\/([A-Za-z0-9_]+)$/);
  if (req.method !== "POST" || !match) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, description: "Not Found" }));
    return;
  }

  const method = match[1];
  let payload: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad body");
    payload = parsed as Record<string, unknown>;
  } catch {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, description: "Bad Request: invalid JSON" }));
    return;
  }

  console.log(`\n[mock-telegram] ${method}`);
  const display = { ...payload };
  if (typeof display.text === "string" && display.text.length > 900) {
    display.text = `${display.text.slice(0, 900)}…`;
  }
  console.log(JSON.stringify(display, null, 2));

  let result: unknown = true;
  if (method === "sendMessage") {
    result = {
      message_id: nextMessageId++,
      chat: { id: payload.chat_id, type: "private" },
      date: Math.floor(Date.now() / 1000),
      text: payload.text,
    };
  } else if (method === "answerCallbackQuery") {
    result = true;
  }

  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: true, result }));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Mock Telegram API listening on http://127.0.0.1:${port} (dev only)`);
  console.log("Set TELEGRAM_API_BASE=http://127.0.0.1:8788 in worker/.dev.vars to use it.");
});
