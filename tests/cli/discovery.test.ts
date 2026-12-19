import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SERVER_URL, resolveServer } from "@/cli/discovery";
import { EXIT_USAGE } from "@/cli/errors";
import { runCli } from "@/cli/run";
import { createTestContext, startMockServer, makeContactsResponse } from "./helpers";

describe("CLI server discovery", () => {
  let dataDirectory: string;

  beforeEach(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-cli-"));
  });

  afterEach(() => {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });

  function writeRuntimeFile(payload: unknown): void {
    fs.writeFileSync(path.join(dataDirectory, "runtime.json"), JSON.stringify(payload), "utf8");
  }

  it("prefers --server over every other source", () => {
    writeRuntimeFile({ port: 44444 });
    const { context } = createTestContext({
      env: { WEIBO_IM_SERVER: "http://127.0.0.1:5555", WEIBO_IM_DATA_DIR: dataDirectory },
    });
    expect(resolveServer(context, "http://127.0.0.1:6666")).toEqual({
      baseUrl: "http://127.0.0.1:6666",
      source: "flag",
    });
  });

  it("prefers WEIBO_IM_SERVER over runtime.json", () => {
    writeRuntimeFile({ port: 44444 });
    const { context } = createTestContext({
      env: { WEIBO_IM_SERVER: "http://127.0.0.1:5555", WEIBO_IM_DATA_DIR: dataDirectory },
    });
    expect(resolveServer(context, undefined)).toEqual({
      baseUrl: "http://127.0.0.1:5555",
      source: "env",
    });
  });

  it("falls back to the port in runtime.json", () => {
    writeRuntimeFile({ port: 44444, parentPid: 1, serverPid: 2 });
    const { context } = createTestContext({ env: { WEIBO_IM_DATA_DIR: dataDirectory } });
    expect(resolveServer(context, undefined)).toEqual({
      baseUrl: "http://127.0.0.1:44444",
      source: "runtime-file",
    });
  });

  it("falls back to the built-in default when runtime.json is missing or unusable", () => {
    const { context } = createTestContext({ env: { WEIBO_IM_DATA_DIR: dataDirectory } });
    expect(resolveServer(context, undefined)).toEqual({
      baseUrl: DEFAULT_SERVER_URL,
      source: "default",
    });

    writeRuntimeFile({ port: "not-a-number" });
    expect(resolveServer(context, undefined).source).toBe("default");

    fs.writeFileSync(path.join(dataDirectory, "runtime.json"), "{ broken", "utf8");
    expect(resolveServer(context, undefined).source).toBe("default");
  });

  it("uses the macOS application support path when no data directory is configured", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-home-"));
    const runtimeDirectory = path.join(home, "Library", "Application Support", "com.someblue.weibo-im");
    fs.mkdirSync(runtimeDirectory, { recursive: true });
    fs.writeFileSync(path.join(runtimeDirectory, "runtime.json"), JSON.stringify({ port: 40001 }));

    const { context } = createTestContext({ env: {}, platform: "darwin", homeDir: home });
    expect(resolveServer(context, undefined)).toEqual({
      baseUrl: "http://127.0.0.1:40001",
      source: "runtime-file",
    });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("strips a trailing slash so path joining stays predictable", () => {
    const { context } = createTestContext();
    expect(resolveServer(context, "http://127.0.0.1:3000/").baseUrl).toBe("http://127.0.0.1:3000");
  });

  it("rejects a malformed --server with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["whoami", "--server", "not-a-url"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("--server must be an absolute http(s) URL");
  });

  it("rejects a malformed WEIBO_IM_SERVER with exit code 2", async () => {
    const captured = createTestContext({ env: { WEIBO_IM_SERVER: "ftp://example.com" } });
    const exitCode = await runCli(["whoami"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("WEIBO_IM_SERVER must use the http or https scheme");
  });

  it("actually talks to the discovered server", async () => {
    const server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse([]) },
    });
    writeRuntimeFile({ port: server.port });
    const captured = createTestContext({ env: { WEIBO_IM_DATA_DIR: dataDirectory } });

    const exitCode = await runCli(["contacts"], captured.context);
    expect(exitCode).toBe(0);
    expect(server.requestsFor("/api/desktop/health")).toHaveLength(1);
    await server.close();
  });
});
