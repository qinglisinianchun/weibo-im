import { build } from "esbuild";
import { copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const output = process.argv[2] || "dist/acp";
const packages = "node_modules/@agentclientprotocol";
const claude = realpathSync(path.join(packages, "claude-agent-acp"));
mkdirSync(output, { recursive: true });
// Codex publishes a standalone JS entry. CODEX_PATH selects the user's executable.
copyFileSync(path.join(packages, "codex-acp/dist/index.js"), path.join(output, "codex.mjs"));
await build({
  entryPoints: [path.join(claude, "dist/index.js")],
  outfile: path.join(output, "claude.mjs"),
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  legalComments: "eof",
});
copyFileSync(path.join(claude, "LICENSE"), path.join(output, "claude-LICENSE"));
copyFileSync(path.join(packages, "codex-acp/LICENSE"), path.join(output, "codex-LICENSE"));
const sdk = createRequire(path.join(claude, "package.json")).resolve("@anthropic-ai/claude-agent-sdk");
copyFileSync(path.join(path.dirname(sdk), "LICENSE.md"), path.join(output, "claude-sdk-LICENSE.md"));
