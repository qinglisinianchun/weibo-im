import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAdapter } from "@/server/acp/adapters";
import { discoverLocalAgents } from "@/server/acp/local-agents";

describe("local ACP Agent discovery", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-acp-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function executable(directory: string, name: string): string {
    fs.mkdirSync(directory, { recursive: true });
    const filename = path.join(directory, name);
    fs.writeFileSync(filename, "intentionally not a runnable program", { mode: 0o700 });
    return filename;
  }

  it("finds installed executables in PATH order and uses fixed stdio arguments", () => {
    const primary = path.join(root, "primary path");
    const secondary = path.join(root, "secondary");
    const cursor = executable(primary, "cursor-agent");
    executable(secondary, "cursor-agent");
    const copilot = executable(secondary, "copilot");
    const gemini = executable(secondary, "gemini");

    expect(discoverLocalAgents({
      searchPath: [primary, secondary].join(path.delimiter),
      platform: "linux",
    })).toMatchObject([
      { id: "custom-detected-cursor", command: cursor, args: ["acp"], env: {} },
      { id: "custom-detected-gemini", command: gemini, args: ["--acp"], env: {} },
      { id: "custom-detected-github-copilot-cli", command: copilot, args: ["--acp", "--stdio"], env: {} },
    ]);
  });

  it("discovers Windows native executables and ignores extensionless scripts", () => {
    const command = executable(root, "codex-acp.exe");
    executable(root, "claude-agent-acp");
    expect(discoverLocalAgents({ searchPath: root, platform: "win32" })).toMatchObject([{ id: "codex", command }]);
  });

  it("uses the bundled Node to launch a Windows npm-installed ACP entry point", () => {
    const script = executable(path.join(root, "node_modules", "fake-agent"), "index.mjs");
    fs.writeFileSync(path.join(root, "codex-acp.cmd"), '"%_prog%" "%dp0%\\node_modules\\fake-agent\\index.mjs" %*');
    expect(discoverLocalAgents({ searchPath: root, platform: "win32" })).toMatchObject([
      { id: "codex", command: process.execPath, args: [script] },
    ]);
  });

  it.skipIf(process.platform === "win32")("does not list generic aliases, missing commands, directories, or non-executables", () => {
    executable(root, "agent");
    executable(root, "codex");
    executable(root, "claude");
    fs.mkdirSync(path.join(root, "opencode"));
    fs.writeFileSync(path.join(root, "goose"), "not executable", { mode: 0o600 });
    fs.symlinkSync(path.join(root, "missing"), path.join(root, "kiro-cli"));

    expect(discoverLocalAgents({ searchPath: root, bridgeDirectory: root, platform: "linux" })).toEqual([]);
  });

  it("pairs each shipped bridge with its installed CLI and prefers an installed ACP command", () => {
    const cli = executable(root, "claude");
    fs.writeFileSync(path.join(root, "claude.mjs"), "");
    fs.writeFileSync(path.join(root, "codex.mjs"), "");
    const discover = () => discoverLocalAgents({ searchPath: root, bridgeDirectory: root, platform: "linux" });
    expect(discover()).toMatchObject([{ id: "claude", command: process.execPath,
      args: [path.join(root, "claude.mjs")], env: { CLAUDE_CODE_EXECUTABLE: cli } }]);
    const native = executable(root, "claude-agent-acp");
    expect(discover()).toMatchObject([{ id: "claude", command: native, args: [], env: {} }]);
  });

  it("locates Grok and Antigravity in their default macOS directories outside PATH", () => {
    const grok = executable(path.join(root, ".grok/bin"), "grok");
    const agy = executable(path.join(root, ".local/bin"), "agy");
    expect(discoverLocalAgents({ searchPath: "", homeDirectory: root, platform: "darwin",
      applicationDirectories: [], macSystemDirectories: [] })).toMatchObject([
      { command: agy, args: ["acp"] }, { command: grok, args: ["agent", "stdio"] },
    ]);
  });

  it("reconnects historical IDs only when a local ACP bridge exists", () => {
    const codex = executable(root, "codex-acp");
    const claude = executable(root, "claude-agent-acp");
    expect(discoverLocalAgents({ searchPath: root, platform: "linux" })).toMatchObject([
      { id: "claude", command: claude, args: [] },
      { id: "codex", command: codex, args: [] },
    ]);
  });

  it.each([["npx", "NPM_CONFIG_OFFLINE", "true"], ["uvx", "UV_OFFLINE", "1"]])(
    "keeps previously registered %s packages offline", (runner, flag, value) => {
      const spec = { id: "registry-old", source: "registry", version: "1.0.0", name: "Old profile",
        command: path.join(root, runner), args: ["old-agent"], env: {} } as const;
      expect(resolveAdapter({ ...spec, args: [...spec.args] }).extraEnv[flag]).toBe(value);
    }
  );

  it("checks documented macOS install locations when PATH omits them", () => {
    const homeDirectory = path.join(root, "home");
    const command = executable(path.join(homeDirectory, ".opencode", "bin"), "opencode");
    const agents = discoverLocalAgents({
      searchPath: "",
      homeDirectory,
      platform: "darwin",
      applicationDirectories: [],
      macSystemDirectories: [],
    });

    expect(agents.find(({ id }) => id === "custom-detected-opencode")).toMatchObject({
      command,
      args: ["acp"],
    });
  });

  it("uses the documented stdio launch arguments for China Agent CLIs", () => {
    const trae = executable(root, "traecli");
    const codebuddy = executable(root, "codebuddy");
    const qodercn = executable(root, "qodercn");
    const qoder = executable(root, "qoder");
    const deepseek = executable(root, "dsh");
    executable(root, "workbuddy");
    executable(root, "zcode");

    expect(discoverLocalAgents({ searchPath: root, platform: "linux" })).toMatchObject([
      { id: "custom-detected-trae", command: trae, args: ["acp", "serve"] },
      { id: "custom-detected-codebuddy-code", command: codebuddy, args: ["--acp"] },
      { id: "custom-detected-qoder-cn", command: qodercn, args: ["--acp"] },
      { id: "custom-detected-qoder", command: qoder, args: ["--acp"] },
      { id: "custom-detected-deepseek-harness", command: deepseek, args: ["--profile", "acp"] },
    ]);
  });

  it("finds the complete DeepSeek desktop CLI bundle, behind an explicit PATH install", () => {
    const applicationDirectory = path.join(root, "Applications");
    const bundle = path.join(applicationDirectory, "DeepSeek Harness.app", "Contents");
    const resources = path.join(bundle, "Resources");
    const launcher = executable(path.join(resources, "runtime", "cli", "bin"), "dsh");
    executable(path.join(bundle, "MacOS"), "DeepSeek Harness");
    const discovery = {
      searchPath: "",
      homeDirectory: root,
      platform: "darwin",
      applicationDirectories: [applicationDirectory],
      macSystemDirectories: [],
    } satisfies Parameters<typeof discoverLocalAgents>[0];
    const discoveredDeepSeek = (searchPath: string) =>
      discoverLocalAgents({ ...discovery, searchPath })
        .find(({ id }) => id === "custom-detected-deepseek-harness");

    const pathCommand = executable(root, "dsh");
    expect(discoveredDeepSeek(root)?.command).toBe(pathCommand);
    expect(discoveredDeepSeek("")).toBeUndefined();
    fs.writeFileSync(path.join(resources, "app.asar"), "packaged runtime");
    expect(discoveredDeepSeek("")?.command).toBe(launcher);
  });
});
