import fs from "node:fs";
import path from "node:path";
import { AgentUnavailableError } from "./errors";
import { acpGlobals } from "./globals";

/**
 * Filesystem and environment wiring for adapter processes (ADR-0003 D7, D8).
 *
 * Paths derive from `process.cwd()` in development, which is the repository root under
 * `next dev`, `next build` and vitest. The packaged app overrides every location through the
 * environment variables below, because its working directory is the data directory.
 */

/** Variables that must never reach an adapter: the agent can read its own environment. */
const SECRET_VARIABLES = ["WEIBO_COOKIE", "WEIBO_SESSION_FILE", "WEIBO_IM_DB"] as const;
const DESKTOP_ENVIRONMENT = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LANGUAGE",
  "TERM", "COLORTERM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "COMSPEC", "PATHEXT",
]);

const AGENTS_FILE = "AGENTS.md";
const CLAUDE_FILE = "CLAUDE.md";

export function resolveDataDirectory(): string {
  const configured = process.env.WEIBO_IM_DATA_DIR?.trim();
  return configured && configured.length > 0 ? configured : path.join(process.cwd(), ".local");
}

export function resolveAgentWorkspace(): string {
  return path.join(resolveDataDirectory(), "agent");
}

/**
 * The bundled `AGENTS.md`. The default resolves under `process.cwd()`, which the standalone
 * server sets to its own directory, and `next.config.ts` pins `resources/agent-workspace` into
 * the traced payload so the file is actually there. `WEIBO_IM_AGENTS_TEMPLATE` stays as an
 * escape hatch for a layout that puts the template somewhere else.
 */
export function resolveAgentsTemplatePath(): string {
  const configured = process.env.WEIBO_IM_AGENTS_TEMPLATE?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }
  return path.join(process.cwd(), "resources", "agent-workspace", AGENTS_FILE);
}

/** Directory holding the `weibo-im` shim; `WEIBO_IM_CLI_DIR` wins, development falls back to `dist/cli`. */
export function resolveCliDirectory(): string {
  const configured = process.env.WEIBO_IM_CLI_DIR?.trim();
  if (configured && configured.length > 0) {
    // Tauri may pass a verbatim drive path. Give shells and the handoff UI a normal drive path.
    if (process.platform === "win32" && configured.startsWith("\\\\?\\") && /^[a-z]:\\/i.test(configured.slice(4))) {
      return configured.slice(4);
    }
    return configured;
  }
  return path.join(process.cwd(), "dist", "cli");
}

/** Loopback origin handed to the CLI inside agent processes. */
export function resolveServerUrl(): string {
  const configured = process.env.WEIBO_IM_SERVER?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }
  const port = process.env.PORT?.trim();
  return `http://127.0.0.1:${port && /^\d{1,5}$/.test(port) ? port : "3000"}`;
}

/**
 * Writes the workspace once per server process: `AGENTS.md` is always overwritten from the
 * template so an upgraded app never runs against stale instructions, and `CLAUDE.md` is a
 * relative symlink to it (a copy on filesystems that refuse symlinks).
 */
export function ensureAgentWorkspace(): string {
  const workspace = resolveAgentWorkspace();
  const globals = acpGlobals();
  if (globals.preparedWorkspace === workspace) {
    return workspace;
  }
  fs.mkdirSync(workspace, { recursive: true });
  const templatePath = resolveAgentsTemplatePath();
  let template: string;
  try {
    // The template location is runtime configuration; bundler tracing cannot pin it down.
    template = fs.readFileSync(/* turbopackIgnore: true */ templatePath, "utf8");
  } catch {
    // The path is only useful to whoever reads the log; the shared sanitizer redacts it anyway.
    console.error(`[acp] the bundled AGENTS.md could not be read at ${templatePath}`);
    throw new AgentUnavailableError(
      "The bundled AGENTS.md is missing from this build; set WEIBO_IM_AGENTS_TEMPLATE to point at it"
    );
  }
  fs.writeFileSync(path.join(workspace, AGENTS_FILE), template, "utf8");
  linkClaudeInstructions(workspace);
  globals.preparedWorkspace = workspace;
  return workspace;
}

function linkClaudeInstructions(workspace: string): void {
  const linkPath = path.join(workspace, CLAUDE_FILE);
  try {
    const existing = fs.lstatSync(linkPath);
    if (existing.isSymbolicLink() && fs.readlinkSync(linkPath) === AGENTS_FILE) {
      return;
    }
    fs.rmSync(linkPath, { force: true, recursive: false });
  } catch {
    // Nothing to replace.
  }
  try {
    fs.symlinkSync(AGENTS_FILE, linkPath);
  } catch {
    fs.copyFileSync(path.join(workspace, AGENTS_FILE), linkPath);
  }
}

/**
 * Environment for an adapter process: the server's own environment (already the captured login
 * shell environment under the desktop app), the CLI directory prepended to `PATH`, the loopback
 * origin and data directory the CLI discovers, and adapter-specific extras.
 */
export function buildChildEnvironment(
  extra: Record<string, string>
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV };
  for (const [name, value] of Object.entries(process.env)) {
    const key = process.platform === "win32" ? name.toUpperCase() : name;
    if (DESKTOP_ENVIRONMENT.has(key) || key.startsWith("LC_")) {
      environment[key] = value;
    }
  }
  Object.assign(environment, extra);
  for (const name of SECRET_VARIABLES) {
    delete environment[name];
  }
  const cliDirectory = resolveCliDirectory();
  const currentPath = environment.PATH;
  environment.PATH =
    currentPath && currentPath.length > 0
      ? `${cliDirectory}${path.delimiter}${currentPath}`
      : cliDirectory;
  environment.WEIBO_IM_SERVER = resolveServerUrl();
  environment.WEIBO_IM_DATA_DIR = resolveDataDirectory();
  return environment;
}
