import { parseArgs, type ParseArgsConfig } from "node:util";
import type { GlobalOptions } from "./context";
import { UsageError } from "./errors";

export type OptionSchema = NonNullable<ParseArgsConfig["options"]>;

/** Accepted by every command; kept in one place so `--help` and parsing cannot drift. */
export const GLOBAL_OPTIONS: OptionSchema = {
  server: { type: "string" },
  json: { type: "boolean", default: false },
  help: { type: "boolean", default: false, short: "h" },
};

export interface ParsedCommandArgs {
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
  global: GlobalOptions;
  helpRequested: boolean;
}

export function parseCommandArgs(
  argv: string[],
  options: OptionSchema,
  usage: string
): ParsedCommandArgs {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      options: { ...GLOBAL_OPTIONS, ...options },
      allowPositionals: true,
      strict: true,
    });
  } catch (error: unknown) {
    throw new UsageError(error instanceof Error ? error.message : "Invalid arguments", usage);
  }

  const values = parsed.values as Record<string, string | boolean | undefined>;
  return {
    values,
    positionals: parsed.positionals,
    global: {
      server: typeof values.server === "string" ? values.server : undefined,
      json: values.json === true,
    },
    helpRequested: values.help === true,
  };
}

export function requireStringOption(
  values: Record<string, string | boolean | undefined>,
  name: string
): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

export function parseIntegerOption(
  rawValue: string | undefined,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
  usage: string
): number {
  if (rawValue === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(rawValue.trim())) {
    throw new UsageError(name + " must be a non-negative decimal integer", usage);
  }
  const parsedValue = Number(rawValue.trim());
  if (parsedValue < minimum || parsedValue > maximum) {
    throw new UsageError(
      name + " must be between " + String(minimum) + " and " + String(maximum),
      usage
    );
  }
  return parsedValue;
}

export interface ParsedConversationKey {
  key: string;
  id: string;
  isGroup: boolean;
}

/**
 * Mirrors the server-side identifier rule (`src/server/weibo/validation.ts`) so a typo is
 * an argument error (exit code 2) instead of a round trip that comes back as HTTP 400.
 */
const CONVERSATION_KEY_PATTERN = /^(group|dm):([1-9]\d{0,31})$/;

export function parseConversationKeyArgument(
  rawValue: string | undefined,
  usage: string
): ParsedConversationKey {
  if (rawValue === undefined || rawValue.trim().length === 0) {
    throw new UsageError("a conversation key is required, for example group:123", usage);
  }
  const match = CONVERSATION_KEY_PATTERN.exec(rawValue.trim());
  if (match === null) {
    throw new UsageError(
      "invalid conversation key '" +
        rawValue.trim() +
        "'; expected group:<id> or dm:<id> with a numeric id",
      usage
    );
  }
  return { key: match[1] + ":" + match[2], id: match[2], isGroup: match[1] === "group" };
}

/** `--before` and `nextCursor` are message ids, which stay strings end to end (ADR-0001). */
export function parseCursorOption(rawValue: string | undefined, usage: string): string | undefined {
  if (rawValue === undefined) {
    return undefined;
  }
  const trimmedValue = rawValue.trim();
  if (!/^\d{1,32}$/.test(trimmedValue)) {
    throw new UsageError("--before must be a numeric message id", usage);
  }
  return trimmedValue;
}

export function expectNoExtraPositionals(positionals: string[], allowed: number, usage: string): void {
  if (positionals.length > allowed) {
    throw new UsageError("unexpected argument '" + positionals[allowed] + "'", usage);
  }
}
