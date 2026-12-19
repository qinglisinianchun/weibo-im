import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "@/types/agent";
import { discoverLocalAgents } from "./local-agents";
import { isProfileId, readLocalAgentProfiles, type LocalAgentProfile } from "./profiles";

export interface AdapterSpec extends LocalAgentProfile {
  source: "custom" | "registry" | "detected";
}

export type ResolvedAdapter = Omit<AdapterSpec, "env"> & { extraEnv: Record<string, string> };

export function listAdapterSpecs(): AdapterSpec[] {
  const profiles = readLocalAgentProfiles();
  const registeredNames = new Set(profiles.map((profile) => profile.name.toLowerCase()));
  return [
    ...profiles.map((profile): AdapterSpec => ({
      ...profile,
      source: profile.id.startsWith("registry-") ? "registry" : "custom",
    })),
    ...discoverLocalAgents()
      .filter((profile) => !registeredNames.has(profile.name.toLowerCase()) &&
        !profiles.some((registered) => registered.id === profile.id))
      .map((profile): AdapterSpec => ({ ...profile, source: "detected" })),
  ];
}

export function getAdapterSpec(agentId: string): AdapterSpec | null {
  const listed = listAdapterSpecs().find((spec) => spec.id === agentId);
  if (listed) return listed;
  if (agentId === "claude" || agentId === "codex") {
    const installed = discoverLocalAgents().find((profile) => profile.id === agentId);
    if (installed) return { ...installed, source: "detected" };
  }
  return null;
}

export function isAgentId(value: unknown): value is AgentId {
  return value === "claude" || value === "codex" || isProfileId(value);
}

export function resolutionFingerprint(adapter: ResolvedAdapter): string {
  const observedPath = adapter.command;
  let observed: fs.Stats | undefined;
  try {
    if (path.isAbsolute(observedPath)) observed = fs.statSync(observedPath, { throwIfNoEntry: false });
  } catch {
    // Launch reports the actual error if the configured executable cannot be accessed.
  }
  return createHash("sha256")
    .update(JSON.stringify([adapter, observed?.ino, observed?.mtimeMs]))
    .digest("hex");
}

export function resolveAdapter({ env, ...spec }: AdapterSpec): ResolvedAdapter {
  // Older Registry profiles used package runners. Reuse their local cache on upgrade.
  const extraEnv = { ...env };
  if (spec.source === "registry") {
    const executable = path.basename(spec.command);
    if (executable === "npx") extraEnv.NPM_CONFIG_OFFLINE = "true";
    if (executable === "uvx") extraEnv.UV_OFFLINE = "1";
  }
  return { ...spec, extraEnv };
}
