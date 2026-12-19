import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "@/types/agent";
import { resolveDataDirectory } from "./env";

type ProfileId = Exclude<AgentId, "claude" | "codex">;

export interface LocalAgentProfile {
  id: AgentId;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  version: string;
}

const MAX_CONFIG_BYTES = 1024 * 1024;
const PROFILE_ID = /^(custom|registry)-[a-z0-9][a-z0-9._-]*$/;
const EXECUTABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROTECTED_ENV = /^(WEIBO_|NODE_|DYLD_|LD_|NPM_CONFIG_|PATH$|HOME$|SHELL$|PNPM_HOME$|UV_TOOL_DIR$|PROXY_ORIGIN$)/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isProfileId(value: unknown): value is ProfileId {
  return typeof value === "string" && value.length <= 80 && PROFILE_ID.test(value);
}

function limitedString(value: unknown, max = 8192): value is string {
  return typeof value === "string" && value.length <= max && !value.includes("\0");
}

function parseProfile(value: unknown): LocalAgentProfile | null {
  if (!isObject(value)) return null;
  const { id, name, command, args, env, version } = value;
  if (
    !isProfileId(id) ||
    !limitedString(name, 200) ||
    !name.trim() ||
    !limitedString(command) ||
    (!path.isAbsolute(command) && !EXECUTABLE_NAME.test(command)) ||
    !Array.isArray(args) ||
    args.length > 96 ||
    !args.every((arg): arg is string => limitedString(arg)) ||
    (env !== undefined && !isObject(env))
  ) {
    return null;
  }
  const cleanEnvironment: Record<string, string> = Object.create(null);
  for (const [key, entry] of Object.entries(env ?? {}).slice(0, 48)) {
    if (key.length <= 128 && ENV_NAME.test(key) && !PROTECTED_ENV.test(key) && limitedString(entry)) {
      cleanEnvironment[key] = entry;
    }
  }
  return {
    id,
    name: name.trim(),
    command,
    args,
    env: cleanEnvironment,
    version: limitedString(version, 200) ? version : "local",
  };
}

/** Only installed profiles from the native settings file can become executable launch targets. */
export function readLocalAgentProfiles(): LocalAgentProfile[] {
  const file = path.join(resolveDataDirectory(), "agent-profiles.json");
  try {
    if (fs.statSync(file).size > MAX_CONFIG_BYTES) return [];
    const input: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isObject(input) || input.version !== 1 || !Array.isArray(input.agents)) return [];
    const agents = new Map<AgentId, LocalAgentProfile>();
    for (const candidate of input.agents.slice(0, 128)) {
      const profile = parseProfile(candidate);
      if (profile && !agents.has(profile.id)) agents.set(profile.id, profile);
    }
    return Array.from(agents.values());
  } catch {
    return [];
  }
}
