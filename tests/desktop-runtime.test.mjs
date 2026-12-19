import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { chromium, webkit, expect } from "@playwright/test";

const windows = process.platform === "win32";
const nodeName = windows ? "node.exe" : "node";
const shimName = windows ? "weibo-im.cmd" : "weibo-im";
const isolatedEnv = windows
  ? { SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, TEMP: os.tmpdir(), PATH: path.join(process.env.SystemRoot, "System32") }
  : { HOME: process.env.HOME, PATH: "/usr/bin:/bin" };
const port = 43184;
const origin = `http://127.0.0.1:${port}`;
let child;
let directory;
let manifest;
let output = "";

function launcherEnvironment(overrides = {}) {
  return {
    ...isolatedEnv,
    WEIBO_DESKTOP_PARENT_PID: String(process.pid),
    PORT: String(port),
    WEIBO_SESSION_FILE: path.join(directory, "missing-session.json"),
    ...overrides,
  };
}

// Runs the relocated payload's own Node from outside the payload with a bare PATH, so nothing
// from the developer's toolchain or the repository can satisfy a lookup.
function runBundledNode(args, environment = {}) {
  return spawnSync(path.join(directory, nodeName), args, {
    cwd: os.tmpdir(),
    encoding: "utf8",
    env: { ...isolatedEnv, ...environment },
  });
}

function symlinksUnder(root) {
  const links = [];
  for (const entry of readdirSync(root)) {
    const filename = path.join(root, entry);
    const stats = lstatSync(filename);
    if (stats.isSymbolicLink()) links.push(filename);
    else if (stats.isDirectory()) links.push(...symlinksUnder(filename));
  }
  return links;
}

// Sends a request with an explicit Host header; fetch() refuses to override Host, so use node:http directly.
function statusWithHost(host, pathname = "/api/desktop/health") {
  return new Promise((resolve, reject) => {
    http.get(`${origin}${pathname}`, { headers: { host } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
}

before(async () => {
  mkdirSync("artifacts", { recursive: true });
  directory = mkdtempSync(path.join(os.tmpdir(), "weibo-desktop-relocated-"));
  cpSync(process.env.DESKTOP_RUNTIME_DIR || "src-tauri/runtime", directory, { recursive: true, verbatimSymlinks: true });
  manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
  child = spawn(path.join(directory, nodeName), [path.join(directory, "launcher.cjs")], {
    cwd: directory,
    env: launcherEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try {
      const response = await fetch(`${origin}/api/desktop/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Server failed to become ready: ${output}`);
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test("the distributed server contains only runtime directories and its Agent template", () => {
  const server = path.join(directory, "server");
  assert.deepEqual(readdirSync(server).sort(), [".next", "node_modules", "package.json", "public", "resources", "server.js"]);
  assert.deepEqual(readdirSync(path.join(server, "resources", "agent-workspace")), ["AGENTS.md"]);
});

test("relocated bundled Node serves exact build without system Node, pnpm, port 3000, tokens, or cookies", async () => {
  const response = await fetch(`${origin}/api/desktop/health`);
  assert.equal(response.status, 200);
  const { architecture, ...health } = await response.json();
  assert.match(architecture, /^(arm64|aarch64|x86_64)$/);
  assert.deepEqual(health, {
    service: "weibo-im-desktop",
    version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
    buildId: manifest.buildId,
    revision: manifest.revision,
    system: windows ? `Windows NT ${os.release()}` : `macOS ${spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.trim()}`,
    // The corner stamp reads these; a packaged build must never report them as unknown.
    builtAt: manifest.builtAt,
    commitAt: manifest.commitAt,
  });
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  const html = await page.text();
  const asset = html.match(/src="([^"]+\.js[^\"]*)"/)[1];
  assert.equal((await fetch(new URL(asset, origin))).status, 200);
});

test("Host allow list admits loopback names and refuses everything else (ADR-0003 D2)", async () => {
  assert.equal(await statusWithHost(`127.0.0.1:${port}`), 200);
  assert.equal(await statusWithHost(`localhost:${port}`), 200);
  assert.equal(await statusWithHost("example.com"), 403);
  assert.equal(await statusWithHost(`127.0.0.1:${port + 1}`), 403);
  assert.equal(await statusWithHost("example.com", "/"), 403);
  assert.equal(await statusWithHost("example.com", "/api/weibo/contacts"), 403);
});

test("missing Weibo credentials yield a session error, never sample history", async () => {
  for (const endpoint of ["contacts", "messages?id=101&isGroup=true"]) {
    const result = await fetch(`${origin}/api/weibo/${endpoint}`);
    assert.equal(result.status, 401);
    const body = await result.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "SESSION_MISSING");
  }
});

test("occupied port fails instead of reusing a different service", async () => {
  const duplicate = spawn(path.join(directory, nodeName), [path.join(directory, "launcher.cjs")], {
    cwd: directory, stdio: "ignore", env: launcherEnvironment(),
  });
  const timeout = setTimeout(() => duplicate.kill(), 5000);
  try {
    const [code] = await once(duplicate, "exit");
    assert.equal(code, 1);
    assert.equal((await fetch(`${origin}/api/desktop/health`)).status, 200);
  } finally { clearTimeout(timeout); }
});

test("read reaches parameter validation regardless of Origin: no CSRF origin check remains", async () => {
  const session = path.join(directory, "missing-session.json");
  writeFileSync(session, JSON.stringify({ cookie: "synthetic-not-a-real-weibo-session", uid: "9001" }), { mode: 0o600 });
  try {
    for (const requestOrigin of [origin, "https://example.com"]) {
      const response = await fetch(`${origin}/api/weibo/read`, { method: "POST",
        headers: { Origin: requestOrigin, "Content-Type": "application/json" }, body: "{}" });
      assert.equal(response.status, 400, `Origin ${requestOrigin}`);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "INVALID_PARAMS");
    }
  } finally { rmSync(session); }
});

test("payload ships the CLI bundle and its shim, runnable by the bundled Node (ADR-0003 D6, D10)", () => {
  const cli = path.join(directory, "cli");
  for (const name of ["cli.cjs", shimName]) {
    assert.ok(manifest.files[`cli/${name}`], `${name} is listed in the manifest`);
    if (!windows) assert.equal(statSync(path.join(cli, name)).mode & 0o111, 0o111, `${name} is executable`);
  }
  if (!windows) assert.ok(readFileSync(path.join(cli, shimName), "utf8").startsWith("#!/bin/sh\n"));
  const bundle = runBundledNode([path.join(cli, "cli.cjs"), "--help"]);
  assert.equal(bundle.status, 0, bundle.stderr);
  assert.match(bundle.stdout, /^weibo-im - read-only access to the local Weibo IM desktop app/);
  // PATH holds no node, so succeeding here proves the shim found the bundled one beside it
  // rather than falling back, and that the lookup survives relocation.
  const shim = spawnSync(windows ? process.env.ComSpec : path.join(cli, shimName), windows ? ["/d", "/c", shimName, "--help"] : ["--help"], {
    cwd: cli, encoding: "utf8", env: isolatedEnv,
  });
  assert.equal(shim.status, 0, shim.stderr);
  assert.equal(shim.stdout, bundle.stdout);
});

test("the distributed runtime contains no Agent provider packages or executables", () => {
  assert.equal(existsSync(path.join(directory, "adapters")), false);
  assert.equal(manifest.adapters, undefined);
  assert.deepEqual(readdirSync(path.join(directory, "acp")).sort(), [
    "claude-LICENSE", "claude-sdk-LICENSE.md", "claude.mjs", "codex-LICENSE", "codex.mjs",
  ]);
  for (const id of ["claude", "codex"]) {
    const bridge = runBundledNode([path.join(directory, "acp", id + ".mjs"), "--version"]);
    assert.equal(bridge.status, 0, bridge.stderr);
    assert.match(bridge.stdout, /\d+\.\d+\.\d+/);
  }
  const provider = /(?:^|[/+])(?:@anthropic-ai|@openai[/+]codex[^/]*|claude-agent-acp|codex-acp|claude|codex)(?:$|[/@])/;
  for (const filename of Object.keys(manifest.files)) assert.doesNotMatch(filename, provider);
  const payloadRoot = realpathSync(directory);
  for (const link of symlinksUnder(directory)) assert.ok(realpathSync(link).startsWith(`${payloadRoot}/`));
});

test("launcher points the server at the payload's CLI directory, ignoring inherited values", () => {
  // Intercept the server require so the launcher's environment can be read without starting a second server.
  const probe = path.join(directory, "launcher-probe.cjs");
  writeFileSync(probe, `const Module = require("node:module");
const original = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id.endsWith("server.js")) {
    process.stdout.write(JSON.stringify({ cli: process.env.WEIBO_IM_CLI_DIR }));
    process.exit(0);
  }
  return original.apply(this, arguments);
};
`);
  try {
    const result = spawnSync(path.join(directory, nodeName), ["--require", probe, path.join(directory, "launcher.cjs")], {
      cwd: directory, encoding: "utf8",
      env: launcherEnvironment({ WEIBO_IM_CLI_DIR: "/elsewhere/cli" }),
    });
    assert.equal(result.status, 0, result.stderr);
    // Node resolves the main module through realpath, so __dirname-derived values are canonical paths.
    const payloadRoot = realpathSync(directory);
    assert.deepEqual(JSON.parse(result.stdout), { cli: path.join(payloadRoot, "cli") });
  } finally { rmSync(probe); }
});

test("server exits when its owning process no longer exists", async () => {
  const orphan = spawn(path.join(directory, nodeName), [path.join(directory, "launcher.cjs")], {
    cwd: directory, stdio: "ignore",
    env: launcherEnvironment({ WEIBO_DESKTOP_PARENT_PID: "99999999", PORT: "43185" }),
  });
  const timeout = setTimeout(() => orphan.kill(), 5000);
  try {
    const [code] = await once(orphan, "exit");
    assert.equal(code, 0);
  } finally { clearTimeout(timeout); }
});

for (const [engine, browserType] of (windows ? [["Chromium", chromium]] : [["Chromium", chromium], ["WebKit", webkit]])) {
  test(`${engine}: production assets switch groups, auto-read, and receive a later poll`, async () => {
    const browser = await browserType.launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const accountId = "desktop-synthetic-account";
      const upstream = { status: "ok", fetchedAt: 1700000000 };
      const reads = [];
      const message = (id, text) => ({ id, content: text, text, time: 1700000000, sender_id: "9001", sender_screen_name: "测试成员" });
      await page.route("**/api/weibo/contacts*", route => route.fulfill({ json: { ok: true, accountId, upstream,
        contacts: ["101", "202"].map(id => ({ user: { id, type: 2, name: `测试群${id}`, screen_name: `测试群${id}` },
          message: message(`${id}1`, `会话${id}最新内容`), unread_count: reads.includes(id) ? 0 : 2 })) } }));
      await page.route("**/api/weibo/messages*", route => {
        const id = new URL(route.request().url()).searchParams.get("id");
        return route.fulfill({ json: { ok: true, accountId, upstream, conversationKey: `group:${id}`,
          messages: [message(`${id}1`, `会话${id}最新内容`)], hasMore: false, nextCursor: null } });
      });
      await page.route("**/api/weibo/read", route => {
        const id = route.request().postDataJSON().id;
        reads.push(id);
        return route.fulfill({ json: { ok: true, accountId, conversationKey: `group:${id}` } });
      });
      await page.route("**/api/weibo/poll*", route => {
        const id = new URL(route.request().url()).searchParams.get("activeId");
        return route.fulfill({ json: { ok: true, accountId, upstream, conversationKey: `group:${id}`,
          newMessages: [{ ...message(`${id}2`, `会话${id}轮询新增`), time: 1700000010 }] } });
      });
      await page.goto(`${origin}/`);
      try { await expect(page.getByTestId("message-1011")).toBeVisible(); }
      catch { throw new Error(JSON.stringify({ errors, body: await page.locator("body").innerText() })); }
      await expect.poll(() => reads.includes("101")).toBe(true);
      await page.getByTestId("conversation-group-202").click();
      await expect(page.getByTestId("message-2021")).toBeVisible();
      await expect(page.getByTestId("message-1011")).toHaveCount(0);
      await expect.poll(() => reads.includes("202")).toBe(true);
      await expect(page.getByTestId("message-2022")).toBeVisible({ timeout: 10000 });
      await expect(page.getByTestId("conversation-group-202").getByTestId("conversation-unread-badge")).toHaveCount(0);
      await page.screenshot({ path: `artifacts/desktop-${engine.toLowerCase()}.png` });
    } finally { await browser.close(); }
  });
}
