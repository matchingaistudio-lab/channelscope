import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

/**
 * Tiny zero-dependency static preview server for site/dist (Day 5).
 * Local inspection only; production hosting is Cloudflare Pages.
 */

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8090;
const DEFAULT_DIR = path.join("site", "dist");

function printHelp(): void {
  console.log(`ChannelScope — static site preview server

Usage:
  node site/preview.ts [options]

Options:
  --dir <path>    Directory to serve (default: site/dist)
  --port <n>      Port (default: 8090)
  --host <addr>   Bind address (default: 127.0.0.1)
  -h, --help      Show this help

Build first with: npm run site:build
Then open: http://127.0.0.1:8090/
`);
}

function resolveFilePath(rootDir: string, requestPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const relative = decoded.replace(/^\/+/, "");
  const candidate = path.resolve(rootDir, relative);
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (candidate !== rootDir && !candidate.startsWith(rootWithSep)) return null;
  return candidate;
}

function findFile(rootDir: string, requestPath: string): { filePath: string; status: number } | null {
  const candidate = resolveFilePath(rootDir, requestPath);
  if (!candidate) return null;
  try {
    const stats = statSync(candidate);
    if (stats.isFile()) return { filePath: candidate, status: 200 };
    if (stats.isDirectory()) {
      const indexFile = path.join(candidate, "index.html");
      if (existsSync(indexFile) && statSync(indexFile).isFile()) {
        return { filePath: indexFile, status: 200 };
      }
    }
  } catch {
    // Fall through to 404 handling.
  }
  const notFound = path.join(rootDir, "404.html");
  if (existsSync(notFound)) return { filePath: notFound, status: 404 };
  return null;
}

export function createPreviewServer(rootDir: string): http.Server {
  const resolvedRoot = path.resolve(rootDir);
  return http.createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      response.end("Method Not Allowed");
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("Bad Request");
      return;
    }

    const found = findFile(resolvedRoot, pathname);
    if (!found) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("Not Found — run npm run site:build first.");
      return;
    }

    const ext = path.extname(found.filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    response.writeHead(found.status, {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    createReadStream(found.filePath).pipe(response);
  });
}

async function main(): Promise<number> {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: false,
      options: {
        dir: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    console.error(`Argument error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (parsedArgs.values.help) {
    printHelp();
    return 0;
  }

  const dir = path.resolve(process.cwd(), parsedArgs.values.dir?.trim() || DEFAULT_DIR);
  if (!existsSync(path.join(dir, "index.html"))) {
    console.error(`No index.html found in ${dir}. Run "npm run site:build" first.`);
    return 1;
  }

  const host = parsedArgs.values.host?.trim() || DEFAULT_HOST;
  const portRaw = parsedArgs.values.port?.trim();
  const port = portRaw === undefined ? DEFAULT_PORT : Number(portRaw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    console.error("Argument error: --port must be an integer between 1 and 65535");
    return 2;
  }

  const server = createPreviewServer(dir);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  console.log(`ChannelScope static preview: http://${host}:${port}/ (serving ${dir})`);
  console.log("Press Ctrl+C to stop.");
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      server.close(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();

if (isMain) {
  main()
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((error) => {
      console.error("Preview server failed:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
