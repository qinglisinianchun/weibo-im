import { afterEach, describe, expect, it } from "vitest";
import { EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { COMMAND_NAMES, runCli } from "@/cli/run";
import {
  createTestContext,
  makeContactsResponse,
  startMockServer,
  type MockServer,
} from "./helpers";

describe("weibo-im dispatch", () => {
  let server: MockServer | null = null;

  afterEach(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("exposes exactly the six commands frozen by the ADR", () => {
    expect(COMMAND_NAMES).toEqual(["whoami", "contacts", "messages", "search", "watch", "image"]);
  });

  it("prints the root help on --help, -h and help", async () => {
    for (const argument of ["--help", "-h", "help"]) {
      const captured = createTestContext();
      expect(await runCli([argument], captured.context)).toBe(EXIT_SUCCESS);
      expect(captured.stdout()).toContain("Usage: weibo-im <command> [options]");
      expect(captured.stderr()).toBe("");
    }
  });

  it("prints a per command help without contacting the service", async () => {
    for (const commandName of COMMAND_NAMES) {
      const captured = createTestContext();
      expect(await runCli([commandName, "--help"], captured.context)).toBe(EXIT_SUCCESS);
      expect(captured.stdout()).toContain("Usage: weibo-im " + commandName);
      expect(captured.stdout()).toContain("Exit status:");
    }
  });

  it("exits 2 with a usage hint when no command is given", async () => {
    const captured = createTestContext();
    expect(await runCli([], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain('Run "weibo-im --help"');
    expect(captured.stdout()).toBe("");
  });

  it("accepts global options placed before the command, as pnpm weibo-im does", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse([]) },
    });
    const captured = createTestContext({ isTty: true });

    const exitCode = await runCli(
      ["--server", server.url, "--json", "contacts", "--filter", "group"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(JSON.parse(captured.stdout())).toMatchObject({ filter: "group", count: 0 });
  });

  it("treats an unknown leading option as an argument error", async () => {
    const captured = createTestContext();
    expect(await runCli(["--verbose", "contacts"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("unknown option '--verbose'");
  });

  it("reports an unknown command with the list of valid ones", async () => {
    const captured = createTestContext();
    expect(await runCli(["send", "group:1", "hi"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("unknown command 'send'");
    expect(captured.stderr()).toContain("whoami, contacts, messages, search, watch, image");
  });

  it("leaks no cookie value and no host path through the help text", async () => {
    const captured = createTestContext();
    await runCli(["--help"], captured.context);
    for (const commandName of COMMAND_NAMES) {
      await runCli([commandName, "--help"], captured.context);
    }
    const helpText = captured.stdout();
    expect(helpText).not.toMatch(/cookie\s*[:=]\s*\S*=/i);
    expect(helpText).not.toMatch(/\bSUB=/);
    expect(helpText).not.toMatch(/\/Users\//);
    expect(helpText).not.toMatch(/\/private\/|\/var\/folders\//);
  });
});
