import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Loopback needs no gzip, and compression would buffer the agent SSE stream (ADR-0003 D9).
  compress: false,
  // The WebIM file limit is 100 MiB. Leave room for the multipart envelope in Next's proxy.
  experimental: { proxyClientMaxBodySize: "101mb" },
  // The ACP SDK is ESM and only ever runs in Node; keep it out of the server bundle.
  serverExternalPackages: ["@agentclientprotocol/sdk"],
  outputFileTracingExcludes: {
    "/*": ["./.local/**/*", "./log/**/*", "./.github/**/*", "./.env*", "./.git/**/*", "./test-results/**/*", "./docs/**/*", "./tests/**/*", "./gemini-*.log", "./src-tauri/**/*", "./artifacts/**/*"],
  },
  // The agent workspace template is read through `fs` at runtime (ADR-0003 D7), so nothing in
  // the module graph points at it. Pinning it here keeps it in the standalone payload no matter
  // how the agent routes are refactored, instead of relying on the tracer's own heuristics.
  outputFileTracingIncludes: {
    "/*": ["./resources/agent-workspace/**/*"],
  },
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
