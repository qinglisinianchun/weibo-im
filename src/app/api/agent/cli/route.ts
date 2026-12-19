import path from "node:path";
import { resolveCliDirectory, resolveServerUrl } from "@/server/acp";
import { jsonResponse } from "@/server/weibo/http";
import type { AgentCliResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

function loopbackOrigin(): string {
  try {
    const configured = new URL(resolveServerUrl());
    if (configured.protocol === "http:" &&
        (configured.hostname === "127.0.0.1" || configured.hostname === "localhost") &&
        !configured.username && !configured.password) {
      return configured.origin;
    }
  } catch {
    // The CLI discovers a default loopback address if no override is needed.
  }
  const port = process.env.PORT?.trim() ?? "";
  return `http://127.0.0.1:${/^\d{1,5}$/.test(port) ? port : "3000"}`;
}

export function GET() {
  const body: AgentCliResponse = {
    ok: true,
    command: path.resolve(resolveCliDirectory(), process.platform === "win32" ? "weibo-im.cmd" : "weibo-im"),
    server: loopbackOrigin(),
  };
  return jsonResponse(body);
}
