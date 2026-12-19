import fs from "node:fs";
import path from "node:path";
import type { CliContext } from "./context";
import { UsageError } from "./errors";

export const DEFAULT_SERVER_URL = "http://127.0.0.1:43183";
export const MACOS_DATA_DIRECTORY_SUFFIX = path.join(
  "Library",
  "Application Support",
  "com.someblue.weibo-im"
);

export type ServerSource = "flag" | "env" | "runtime-file" | "default";

export interface ResolvedServer {
  baseUrl: string;
  source: ServerSource;
}

/**
 * Discovery order is frozen by ADR-0003: `--server`, `WEIBO_IM_SERVER`, the `port` in
 * `runtime.json`, then the built-in default. `runtime.json` may be stale, which is why
 * every command still probes `/api/desktop/health` afterwards.
 */
export function resolveServer(context: CliContext, serverFlag: string | undefined): ResolvedServer {
  if (serverFlag !== undefined) {
    return { baseUrl: normalizeBaseUrl(serverFlag, "--server"), source: "flag" };
  }

  const environmentServer = context.env.WEIBO_IM_SERVER;
  if (environmentServer !== undefined && environmentServer.trim().length > 0) {
    return { baseUrl: normalizeBaseUrl(environmentServer, "WEIBO_IM_SERVER"), source: "env" };
  }

  const runtimePort = readRuntimePort(context);
  if (runtimePort !== null) {
    return { baseUrl: "http://127.0.0.1:" + String(runtimePort), source: "runtime-file" };
  }

  return { baseUrl: DEFAULT_SERVER_URL, source: "default" };
}

function normalizeBaseUrl(rawValue: string, origin: string): string {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawValue.trim());
  } catch {
    throw new UsageError(origin + " must be an absolute http(s) URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new UsageError(origin + " must use the http or https scheme");
  }
  return parsedUrl.origin + parsedUrl.pathname.replace(/\/+$/, "");
}

/**
 * Any problem reading `runtime.json` falls through to the next discovery step without a
 * message: the file path is host state and must never reach the output (ADR-0003).
 */
function readRuntimePort(context: CliContext): number | null {
  const runtimeFilePath = resolveRuntimeFilePath(context);
  if (runtimeFilePath === null) {
    return null;
  }
  let rawContent: string;
  try {
    rawContent = fs.readFileSync(runtimeFilePath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const port = (parsed as { port?: unknown }).port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return port;
}

function resolveRuntimeFilePath(context: CliContext): string | null {
  const dataDirectory = context.env.WEIBO_IM_DATA_DIR;
  if (dataDirectory !== undefined && dataDirectory.trim().length > 0) {
    return path.join(dataDirectory.trim(), "runtime.json");
  }
  if (context.platform === "win32" && context.env.APPDATA) {
    return path.join(context.env.APPDATA, "com.someblue.weibo-im", "runtime.json");
  }
  if (context.platform === "darwin" && context.homeDir.length > 0) {
    return path.join(context.homeDir, MACOS_DATA_DIRECTORY_SUFFIX, "runtime.json");
  }
  return null;
}
