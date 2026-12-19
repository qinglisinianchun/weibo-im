import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalAgentProfile } from "./profiles";

interface StdioAgent {
  slug: string;
  legacyId?: "claude" | "codex";
  name: string;
  executable: string;
  args: readonly string[];
  macHomeBin?: string;
  macApp?: {
    name: string;
    launcher: string;
    host: string;
    archive: string;
  };
}

// Cursor's official installer exposes both agent and cursor-agent. Only the distinct
// executable name is suitable for discovery, since other software can also install agent.
const STDIO_AGENTS: readonly StdioAgent[] = [
  // Keep the stored session IDs when the user supplies the corresponding ACP executable.
  { slug: "claude", legacyId: "claude", name: "Claude Code", executable: "claude-agent-acp", args: [] },
  { slug: "codex", legacyId: "codex", name: "Codex", executable: "codex-acp", args: [] },
  { slug: "antigravity", name: "Google Antigravity", executable: "agy", args: ["acp"], macHomeBin: ".local/bin" },
  { slug: "grok-build", name: "Grok Build", executable: "grok", args: ["agent", "stdio"], macHomeBin: ".grok/bin" },
  { slug: "amp", name: "Amp", executable: "amp-acp", args: [] },
  { slug: "cline", name: "Cline", executable: "cline", args: ["--acp"] },
  { slug: "kilo", name: "Kilo", executable: "kilo", args: ["acp"] },
  { slug: "pi-acp", name: "pi ACP", executable: "pi-acp", args: [] },
  { slug: "cursor", name: "Cursor", executable: "cursor-agent", args: ["acp"], macHomeBin: ".local/bin" },
  { slug: "opencode", name: "OpenCode", executable: "opencode", args: ["acp"], macHomeBin: ".opencode/bin" },
  { slug: "gemini", name: "Gemini CLI", executable: "gemini", args: ["--acp"] },
  { slug: "github-copilot-cli", name: "GitHub Copilot CLI", executable: "copilot", args: ["--acp", "--stdio"] },
  { slug: "kiro", name: "Kiro CLI", executable: "kiro-cli", args: ["acp"], macHomeBin: ".local/bin" },
  { slug: "goose", name: "Goose", executable: "goose", args: ["acp"], macHomeBin: ".local/bin" },
  { slug: "qwen-code", name: "Qwen Code", executable: "qwen", args: ["--acp"] },
  { slug: "kimi", name: "Kimi Code", executable: "kimi", args: ["acp"], macHomeBin: ".local/bin" },
  { slug: "mistral-vibe", name: "Mistral Vibe", executable: "vibe-acp", args: [] },
  { slug: "trae", name: "TRAE CLI", executable: "traecli", args: ["acp", "serve"], macHomeBin: ".local/bin" },
  { slug: "codebuddy-code", name: "CodeBuddy Code", executable: "codebuddy", args: ["--acp"] },
  { slug: "qoder-cn", name: "Qoder CN CLI", executable: "qodercn", args: ["--acp"] },
  { slug: "qoder", name: "Qoder CLI", executable: "qoder", args: ["--acp"] },
  {
    slug: "deepseek-harness",
    name: "DeepSeek Harness",
    executable: "dsh",
    args: ["--profile", "acp"],
    macApp: {
      name: "DeepSeek Harness.app",
      // The vendor's terminal shim dispatches the CLI using the app's own installed runtime.
      launcher: "Contents/Resources/runtime/cli/bin/dsh",
      host: "Contents/MacOS/DeepSeek Harness",
      archive: "Contents/Resources/app.asar",
    },
  },
];

interface DiscoveryEnvironment {
  searchPath?: string;
  homeDirectory?: string;
  platform?: NodeJS.Platform;
  applicationDirectories?: readonly string[];
  macSystemDirectories?: readonly string[];
  bridgeDirectory?: string;
}

function isAccessibleFile(filename: string, mode: number): boolean {
  try {
    if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) return false;
    fs.accessSync(filename, mode);
    return true;
  } catch {
    return false;
  }
}

function findMacAppLauncher(
  app: NonNullable<StdioAgent["macApp"]>,
  applicationDirectories: readonly string[],
): string | undefined {
  for (const directory of applicationDirectories.filter(path.isAbsolute)) {
    const bundle = path.join(directory, app.name);
    const launcher = path.join(bundle, app.launcher);
    if (
      isAccessibleFile(launcher, fs.constants.X_OK) &&
      isAccessibleFile(path.join(bundle, app.host), fs.constants.X_OK) &&
      isAccessibleFile(path.join(bundle, app.archive), fs.constants.R_OK)
    ) {
      return launcher;
    }
  }
  return undefined;
}

// npm installs Node CLIs as .cmd launchers. Resolve their package entry point without a shell.
function windowsNodeEntry(directory: string, executable: string): string | undefined {
  try {
    const shim = path.join(directory, executable + ".cmd");
    const stat = fs.statSync(shim, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 16384) return undefined;
    const match = /"%(?:dp0%|~dp0)[\\/]?(node_modules[\\/][^"%\r\n]+\.(?:cjs|mjs|js))"\s+%\*/i.exec(fs.readFileSync(shim, "utf8"));
    if (!match) return undefined;
    const modules = path.join(directory, "node_modules");
    const script = path.resolve(directory, ...match[1].split(/[\\/]/));
    if (!script.startsWith(modules + path.sep) || !isAccessibleFile(script, fs.constants.R_OK)) return undefined;
    return script;
  } catch {
    return undefined;
  }
}

/** Resolves known local ACP commands without starting them or using an installer. */
export function discoverLocalAgents({
  searchPath = process.env.PATH ?? "",
  homeDirectory = os.homedir(),
  platform = process.platform,
  applicationDirectories = ["/Applications", path.join(homeDirectory, "Applications")],
  macSystemDirectories = ["/opt/homebrew/bin", "/usr/local/bin"],
  bridgeDirectory = process.env.WEIBO_IM_BRIDGE_DIR ?? path.join(process.cwd(), "dist", "acp"),
}: DiscoveryEnvironment = {}): LocalAgentProfile[] {
  const pathDirectories = searchPath.split(path.delimiter).filter(path.isAbsolute);
  const macDirectories = macSystemDirectories.filter(path.isAbsolute);
  const agents: LocalAgentProfile[] = [];

  for (const entry of STDIO_AGENTS) {
    const directories = new Set(pathDirectories);
    if (platform === "darwin") {
      directories.add(path.join(homeDirectory, ".local/bin"));
      if (entry.macHomeBin && path.isAbsolute(homeDirectory)) {
        directories.add(path.join(homeDirectory, entry.macHomeBin));
      }
      for (const directory of macDirectories) directories.add(directory);
    }
    let command: string | undefined;
    let nodeEntry: string | undefined;
    for (const directory of directories) {
      const candidate = path.join(directory, platform === "win32" ? `${entry.executable}.exe` : entry.executable);
      if (isAccessibleFile(candidate, fs.constants.X_OK)) {
        command = candidate;
        break;
      }
      if (platform === "win32") {
        nodeEntry = windowsNodeEntry(directory, entry.executable);
        if (nodeEntry) {
          command = process.execPath;
          break;
        }
      }
    }
    if (!command && platform === "darwin" && entry.macApp) {
      command = findMacAppLauncher(entry.macApp, applicationDirectories);
    }
    const env: Record<string, string> = {};
    if (!command && entry.legacyId) {
      const id = entry.legacyId;
      const bridge = path.join(bridgeDirectory, id + ".mjs");
      const candidates = [...directories].map(directory => path.join(directory, platform === "win32" ? id + ".exe" : id));
      if (platform === "darwin" && id === "codex") {
        candidates.push(...applicationDirectories.map(directory => path.join(directory, "Codex.app/Contents/Resources/codex")));
      }
      const cli = candidates.find(filename => isAccessibleFile(filename, fs.constants.X_OK));
      if (cli && isAccessibleFile(bridge, fs.constants.R_OK)) {
        command = process.execPath;
        nodeEntry = bridge;
        env[id === "codex" ? "CODEX_PATH" : "CLAUDE_CODE_EXECUTABLE"] = cli;
      }
    }
    if (!command) continue;
    agents.push({
      id: entry.legacyId ?? `custom-detected-${entry.slug}`,
      name: entry.name,
      command,
      args: nodeEntry ? [nodeEntry, ...entry.args] : [...entry.args],
      env,
      version: "local",
    });
  }

  return agents;
}
