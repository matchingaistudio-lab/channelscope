import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const ROOT_DIR = path.resolve(import.meta.dirname, "..");
export const WRANGLER_CONFIG = "worker/wrangler.toml";

export interface WranglerRunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function runWrangler(
  args: string[],
  options: { stdio?: "inherit" | "pipe"; cwd?: string } = {},
): WranglerRunResult {
  const bin = path.join(ROOT_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(bin)) {
    throw new Error("Wrangler is not installed. Run: npm install");
  }

  const inherit = options.stdio === "inherit";
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: options.cwd ?? ROOT_DIR,
    env: {
      ...process.env,
      WRANGLER_HIDE_BANNER: "true",
      NO_COLOR: "1",
    },
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
  });

  if (result.error) throw result.error;

  return {
    status: result.status ?? 1,
    stdout: inherit ? "" : (result.stdout ?? ""),
    stderr: inherit ? "" : (result.stderr ?? ""),
  };
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();

if (isMain) {
  try {
    const result = runWrangler(process.argv.slice(2), { stdio: "inherit" });
    process.exitCode = result.status;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
