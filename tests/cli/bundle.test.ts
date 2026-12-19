import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeContactsResponse, makeMessagesResponse, makeMessage, startMockServer, type MockServer } from "./helpers";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const bundlePath = path.join(repositoryRoot, "dist", "cli", "cli.cjs");
const shimPath = path.join(repositoryRoot, "dist", "cli", "weibo-im");

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the packaged bundle the way an agent would, so exit codes are the real ones. */
async function runBundle(args: string[], extraEnv: Record<string, string> = {}): Promise<RunResult> {
  // Discovery variables from the developer's shell would silently redirect these runs.
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.WEIBO_IM_SERVER;
  delete childEnv.WEIBO_IM_DATA_DIR;
  Object.assign(childEnv, extraEnv);

  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [bundlePath, ...args], {
      env: childEnv,
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

describe("packaged CLI bundle", () => {
  let server: MockServer | null = null;

  beforeAll(async () => {
    // The bundle is the deliverable, so the contract test builds it rather than assuming it.
    await execFileAsync(process.execPath, [path.join(repositoryRoot, "scripts", "build-cli.mjs")], {
      cwd: repositoryRoot,
      timeout: 120_000,
    });
  }, 130_000);

  afterAll(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("bundles into a single file with a 0755 shim next to it", () => {
    expect(fs.existsSync(bundlePath)).toBe(true);
    expect(fs.readFileSync(shimPath, "utf8").startsWith("#!/bin/sh\n")).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(shimPath).mode & 0o777).toBe(0o755);
  });

  /**
   * The shim has to serve two layouts: the desktop payload, where Node sits one level
   * above it, and a developer checkout, where it must fall back to the caller's PATH.
   * Both branches are exercised here rather than pinned as source text.
   */
  it.runIf(process.platform === "win32")("runs the Windows CLI shim", async () => {
    const { stdout } = await execFileAsync("cmd.exe", ["/d", "/c", "weibo-im.cmd", "--help"], {
      cwd: path.dirname(shimPath),
    });
    expect(stdout).toContain("weibo-im");
  });

  it.skipIf(process.platform === "win32")("prefers a sibling Node but falls back to the one on PATH", async () => {
    const layout = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-cli-shim-"));
    try {
      const binDirectory = path.join(layout, "cli");
      fs.mkdirSync(binDirectory);
      fs.copyFileSync(bundlePath, path.join(binDirectory, "cli.cjs"));
      fs.copyFileSync(shimPath, path.join(binDirectory, "weibo-im"));
      fs.chmodSync(path.join(binDirectory, "weibo-im"), 0o755);
      const shim = path.join(binDirectory, "weibo-im");

      const withoutSibling = await execFileAsync(shim, ["--help"], {
        env: { ...process.env, PATH: path.dirname(process.execPath) + ":/usr/bin:/bin" },
      });
      expect(withoutSibling.stdout).toContain("weibo-im");

      // A sibling that fails loudly proves the shim picked it over the PATH one.
      const sibling = path.join(layout, "node");
      fs.writeFileSync(sibling, "#!/bin/sh\necho bundled-node-was-used\n");
      fs.chmodSync(sibling, 0o755);
      const withSibling = await execFileAsync(shim, ["--help"], {
        env: { ...process.env, PATH: path.dirname(process.execPath) + ":/usr/bin:/bin" },
      });
      expect(withSibling.stdout.trim()).toBe("bundled-node-was-used");
    } finally {
      fs.rmSync(layout, { recursive: true, force: true });
    }
  });

  it("requires nothing outside the Node built-ins", () => {
    const bundleSource = fs.readFileSync(bundlePath, "utf8");
    const requiredModules = [...bundleSource.matchAll(/require\("([^"]+)"\)/g)].map(
      (match) => match[1]
    );
    expect(requiredModules.length).toBeGreaterThan(0);
    for (const moduleName of requiredModules) {
      expect(moduleName.startsWith("node:")).toBe(true);
    }
  });

  it("prints help and exits 0", async () => {
    const result = await runBundle(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("weibo-im - read-only access to the local Weibo IM desktop app");
    expect(result.stdout).toContain("Exit status:");
  });

  it("exits 2 on an unknown command", async () => {
    const result = await runBundle(["nope"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown command 'nope'");
  });

  it("exits 3 when the app is not running", async () => {
    const result = await runBundle(["whoami", "--server", "http://127.0.0.1:1"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("not reachable");
  });

  it("exits 4 when the service reports an expired session", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": {
        status: 401,
        json: { ok: false, error: { code: "SESSION_EXPIRED", message: "expired" } },
      },
    });
    const result = await runBundle(["whoami", "--server", server.url]);
    expect(result.code).toBe(4);
    await server.close();
    server = null;
  });

  it("reads data over loopback and exits 0", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse([]) },
      "/api/weibo/messages": {
        json: makeMessagesResponse([makeMessage({ id: "1", text: "from the bundle" })]),
      },
    });

    const whoami = await runBundle(["whoami", "--server", server.url]);
    expect(whoami.code).toBe(0);
    expect(JSON.parse(whoami.stdout)).toMatchObject({ accountId: "uid:5566" });

    const messages = await runBundle(["messages", "group:123", "--server", server.url]);
    expect(messages.code).toBe(0);
    expect(JSON.parse(messages.stdout).messages[0].text).toBe("from the bundle");

    await server.close();
    server = null;
  });

  it("discovers the server through WEIBO_IM_SERVER", async () => {
    server = await startMockServer({ "/api/weibo/contacts": { json: makeContactsResponse([]) } });

    const result = await runBundle(["contacts"], { WEIBO_IM_SERVER: server.url });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).count).toBe(0);

    await server.close();
    server = null;
  });
});
