import fs from "node:fs";
import path from "node:path";

/** Register external stdio commands through the same file the desktop settings dialog writes. */
export function writeFakeAgentProfiles(dataDir: string, fixturePath: string, extraEnv = {}) {
  const agents = (["claude", "codex"] as const).map((name) => ({
    id: `custom-${name}`,
    name: name === "claude" ? "Claude Code" : "Codex",
    command: process.execPath,
    args: [fixturePath],
    version: "0.0.0-fake",
    env: {
      FAKE_ACP_STATE_FILE: `fake-acp-state-custom-${name}.json`,
      FAKE_ACP_NAME: name === "codex" ? "codex-acp" : "fake-acp-agent",
      ...extraEnv,
    },
  }));
  fs.writeFileSync(path.join(dataDir, "agent-profiles.json"), JSON.stringify({ version: 1, agents }));
}
