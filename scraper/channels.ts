import { readFile } from "node:fs/promises";
import { normalizeChannelUsername } from "./parse.ts";

export class CliError extends Error {}

export async function loadChannels(positionals: string[], channelsFile: string, limit: number | null): Promise<{
  channels: string[];
  sourceLabel: string;
}> {
  let rawValues: unknown[];
  let sourceLabel: string;

  if (positionals.length > 0) {
    rawValues = positionals;
    sourceLabel = "CLI arguments";
  } else {
    sourceLabel = channelsFile;
    let content: string;
    try {
      content = await readFile(channelsFile, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError(`Cannot read channels file "${channelsFile}": ${message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError(`Invalid JSON in "${channelsFile}": ${message}`);
    }
    if (Array.isArray(parsed)) {
      rawValues = parsed;
    } else if (
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { channels?: unknown }).channels)
    ) {
      rawValues = (parsed as { channels: unknown[] }).channels;
    } else {
      throw new CliError(`"${channelsFile}" must contain a JSON array of usernames or { "channels": [...] }`);
    }
  }

  if (rawValues.length === 0) throw new CliError("Channel list is empty");

  const channels: string[] = [];
  const seen = new Set<string>();
  const invalid: string[] = [];

  for (const raw of rawValues) {
    if (typeof raw !== "string") {
      invalid.push(String(raw));
      continue;
    }
    const normalized = normalizeChannelUsername(raw);
    if (!normalized) {
      invalid.push(raw);
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    channels.push(normalized);
  }

  if (invalid.length > 0) {
    throw new CliError(`Invalid channel username(s): ${invalid.join(", ")}`);
  }
  if (channels.length === 0) throw new CliError("No valid channel usernames found");
  if (channels.length > 100) {
    throw new CliError(`Refusing to test ${channels.length} channels in one run (max 100)`);
  }

  return {
    channels: limit === null ? channels : channels.slice(0, limit),
    sourceLabel,
  };
}
