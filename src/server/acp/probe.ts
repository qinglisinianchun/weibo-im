import { sanitizeErrorMessage } from "@/server/weibo/errors";
import type { AgentDescriptor, AgentId } from "@/types/agent";
import { getAdapterSpec, listAdapterSpecs, resolutionFingerprint, resolveAdapter, type AdapterSpec, type ResolvedAdapter } from "./adapters";
import { findConfigOption, selectOffersValue } from "./config";
import { ensureAgentWorkspace } from "./env";
import { AcpError, AgentUnavailableError } from "./errors";
import { acpGlobals } from "./globals";
import {
  createAgentSession,
  discardAgentSession,
  initializeAgent,
  retireProcess,
  setConfigOption,
  spawnAgentProcess,
  waitForExit,
} from "./process";

const PROBE_TTL_SECONDS = 120;

/**
 * Availability probe (ADR-0003 "ACP runtime"): spawn the adapter, `initialize`, then open a
 * throwaway session to learn which config it offers. Results are cached briefly per launch configuration.
 *
 * The throwaway session is handed back to the agent before the process dies, so a probe on
 * every server start does not accumulate empty sessions in the agent's own history.
 */
export async function listAgents(refresh: boolean): Promise<AgentDescriptor[]> {
  const specs = listAdapterSpecs();
  const configured = new Set(specs.map((spec) => spec.id));
  for (const id of acpGlobals().probes.keys()) {
    if (!configured.has(id)) acpGlobals().probes.delete(id);
  }
  const descriptors = await Promise.all(specs.map((spec) => describeAgent(spec, refresh)));
  return descriptors.filter(agent => agent.source !== "detected" || agent.available);
}

async function describeAgent(spec: AdapterSpec, refresh: boolean): Promise<AgentDescriptor> {
  const globals = acpGlobals();
  let adapter: ResolvedAdapter;
  try {
    adapter = resolveAdapter(spec);
  } catch (error: unknown) {
    const descriptor: AgentDescriptor = {
      id: spec.id,
      name: spec.name,
      source: spec.source,
      adapterVersion: "unknown",
      agentVersion: null,
      available: false,
      reason: error instanceof Error ? error.message : "adapter package is missing",
      reasonCode: error instanceof AcpError ? error.errorCode : undefined,
      probedAt: nowSeconds(),
    };
    globals.probes.delete(spec.id);
    return descriptor;
  }

  const fingerprint = resolutionFingerprint(adapter);
  const cached = globals.probes.get(spec.id);
  if (!refresh && cached?.fingerprint === fingerprint &&
      nowSeconds() - cached.descriptor.probedAt < PROBE_TTL_SECONDS) {
    return cached.descriptor;
  }
  const key = `probe:${spec.id}:${fingerprint}`;
  const inflight = globals.probing.get(key);
  if (inflight) {
    return inflight;
  }
  const probe = runProbe(adapter, key).finally(() => {
    globals.probing.delete(key);
  });
  globals.probing.set(key, probe);
  const descriptor = await probe;
  globals.probes.set(spec.id, { fingerprint, descriptor });
  return descriptor;
}

export async function optionsForAgentModel(agentId: AgentId, model: string) {
  const spec = getAdapterSpec(agentId);
  if (!spec) throw new AgentUnavailableError("The selected Agent is unavailable");
  const adapter = resolveAdapter(spec);
  const key = `model-options:${agentId}:${resolutionFingerprint(adapter)}:${model}`;
  const inflight = acpGlobals().probing;
  let pending = inflight.get(key);
  if (!pending) {
    pending = runProbe(adapter, key, model).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  const descriptor = await pending;
  if (!descriptor.available) {
    throw new AcpError(descriptor.reason ?? "Failed to read the selected model options", 422,
      descriptor.reasonCode ?? "MODEL_OPTIONS_UNAVAILABLE");
  }
  return descriptor.configOptions ?? [];
}

async function runProbe(adapter: ResolvedAdapter, key: string, requestedModel?: string): Promise<AgentDescriptor> {
  const workspace = ensureAgentWorkspace();
  const managed = spawnAgentProcess({
    key,
    sessionId: `probe:${adapter.id}`,
    adapter,
    cwd: workspace,
  });
  let agentVersion: string | null = null;
  let reason: string | null = null;
  let reasonCode: string | undefined;
  try {
    const handshakeOnly = adapter.source === "detected" && requestedModel === undefined;
    const initialized = await initializeAgent(managed, handshakeOnly ? 8000 : undefined);
    agentVersion = initialized.agentInfo?.version ?? null;
    if (!handshakeOnly) await createAgentSession(managed, workspace);
    if (requestedModel !== undefined) {
      const option = findConfigOption(managed.configOptions, "model");
      if (!option || !selectOffersValue(option, requestedModel)) {
        throw new AcpError("The selected model is no longer available from this Agent", 422, "MODEL_UNAVAILABLE");
      }
      if (option.currentValue !== requestedModel) await setConfigOption(managed, option.id, requestedModel);
    }
  } catch (error: unknown) {
    reason = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
    reasonCode = error instanceof AcpError ? error.errorCode : undefined;
  } finally {
    await discardAgentSession(managed);
    retireProcess(managed, "closed");
    await waitForExit(managed);
  }
  return {
    id: adapter.id,
    name: adapter.name,
    source: adapter.source,
    adapterVersion: adapter.version,
    agentVersion,
    configOptions: reason === null && managed.acpSessionId ? managed.configOptions : undefined,
    available: reason === null,
    reason,
    reasonCode,
    probedAt: nowSeconds(),
  };
}

export function resetProbeCache(): void {
  acpGlobals().probes.clear();
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
