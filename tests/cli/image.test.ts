import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_REQUEST_FAILED, EXIT_SESSION_EXPIRED, EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { runCli } from "@/cli/run";
import { validateImageUrl } from "@/server/image-proxy/validator";
import { createTestContext, startMockServer, type MockServer } from "./helpers";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("weibo-im image", () => {
  let server: MockServer | null = null;
  let workDirectory: string;

  beforeEach(() => {
    workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-image-"));
  });

  afterEach(async () => {
    fs.rmSync(workDirectory, { recursive: true, force: true });
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("expands a bare fid into a URL the image proxy validator accepts", async () => {
    server = await startMockServer({
      "/api/avatar": { headers: { "content-type": "image/png" }, body: PNG_BYTES },
    });
    const captured = createTestContext();
    const outputPath = path.join(workDirectory, "picture.png");

    const exitCode = await runCli(
      ["image", "4Abc_123", "--out", outputPath, "--server", server.url],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    const requestedUrl = server.requestsFor("/api/avatar")[0].query.url;
    expect(requestedUrl).toBe(
      "https://upload.api.weibo.com/2/mss/msget?fid=4Abc_123&source=209678993"
    );
    // The proxy is the gatekeeper, so assert the CLI stays inside what it allows.
    expect(validateImageUrl(requestedUrl).category).toBe("authenticated-media");

    expect(fs.readFileSync(outputPath)).toEqual(PNG_BYTES);
    expect(JSON.parse(captured.stdout())).toMatchObject({
      ok: true,
      out: outputPath,
      bytes: PNG_BYTES.length,
      contentType: "image/png",
    });
  });

  it("passes a full https URL straight through", async () => {
    server = await startMockServer({
      "/api/avatar": { headers: { "content-type": "image/jpeg" }, body: PNG_BYTES },
    });
    const captured = createTestContext();
    const target = "https://wx1.sinaimg.cn/large/abc.jpg";

    const exitCode = await runCli(
      ["image", target, "--out", path.join(workDirectory, "a.jpg"), "--server", server.url],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(server.requestsFor("/api/avatar")[0].query.url).toBe(target);
    expect(validateImageUrl(target).category).toBe("public-avatar");
  });

  it("rejects a missing --out with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["image", "4Abc"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("--out <file> is required");
    expect(captured.stderr()).toContain("Usage: weibo-im image");
  });

  it("rejects a missing target with exit code 2", async () => {
    const captured = createTestContext();
    expect(await runCli(["image", "--out", "x.png"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("an image fid or https URL is required");
  });

  it("rejects a non https URL with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(
      ["image", "http://example.com/a.png", "--out", "x.png"],
      captured.context
    );
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("only https image URLs can be downloaded");
  });

  it("rejects a fid with illegal characters with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["image", "a b/c", "--out", "x.png"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("neither an https URL nor a valid attachment fid");
  });

  it("maps a proxy rejection to exit code 1 and writes no file", async () => {
    server = await startMockServer({
      "/api/avatar": {
        status: 400,
        json: { ok: false, error: { code: "INVALID_PARAMS", message: "Host is not permitted" } },
      },
    });
    const captured = createTestContext();
    const outputPath = path.join(workDirectory, "missing.png");

    const exitCode = await runCli(
      ["image", "https://example.com/a.png", "--out", outputPath, "--server", server.url],
      captured.context
    );

    expect(exitCode).toBe(EXIT_REQUEST_FAILED);
    expect(captured.stderr()).toContain("INVALID_PARAMS");
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it("maps HTTP 401 to exit code 4", async () => {
    server = await startMockServer({
      "/api/avatar": {
        status: 401,
        json: { ok: false, error: { code: "SESSION_EXPIRED", message: "expired" } },
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["image", "4Abc", "--out", path.join(workDirectory, "a.png"), "--server", server.url],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SESSION_EXPIRED);
  });

  it("reports an unwritable destination as exit code 1", async () => {
    server = await startMockServer({
      "/api/avatar": { headers: { "content-type": "image/png" }, body: PNG_BYTES },
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      [
        "image",
        "4Abc",
        "--out",
        path.join(workDirectory, "no-such-directory", "a.png"),
        "--server",
        server.url,
      ],
      captured.context
    );

    expect(exitCode).toBe(EXIT_REQUEST_FAILED);
    expect(captured.stderr()).toContain("ENOENT");
  });
});
