import os from "node:os";
import type { CliContext } from "./context";
import { EXIT_REQUEST_FAILED } from "./errors";
import { runCli } from "./run";

/**
 * Bundled by `scripts/build-cli.mjs` into `dist/cli/cli.cjs`. This file is the only place
 * that touches the process; everything below it takes a `CliContext` so it can be tested
 * without spawning anything.
 */
const context: CliContext = {
  env: process.env,
  platform: process.platform,
  homeDir: os.homedir(),
  isTty: Boolean(process.stdout.isTTY),
  stdout: (text: string) => {
    process.stdout.write(text);
  },
  stderr: (text: string) => {
    process.stderr.write(text);
  },
  sleep: (milliseconds: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, milliseconds);
    }),
};

// A closed pipe (`weibo-im watch ... | head`) is a normal way to stop the stream.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") {
    process.exit(0);
  }
});

runCli(process.argv.slice(2), context)
  .then((exitCode) => {
    // Setting the code instead of calling exit() lets buffered stdout drain first.
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    process.stderr.write(
      "weibo-im: unexpected failure: " + (error instanceof Error ? error.message : String(error)) + "\n"
    );
    process.exitCode = EXIT_REQUEST_FAILED;
  });
