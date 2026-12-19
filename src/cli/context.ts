/**
 * Everything the CLI touches outside of pure computation. Tests build a context with
 * captured streams and an instant `sleep`, so no command needs a process to run.
 */
export interface CliContext {
  /** Only `WEIBO_IM_SERVER` and `WEIBO_IM_DATA_DIR` are read; a plain dictionary keeps
   *  tests free of the framework augmentations attached to `NodeJS.ProcessEnv`. */
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  homeDir: string;
  /** True when stdout is a terminal; drives table versus JSON rendering. */
  isTty: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  sleep: (milliseconds: number) => Promise<void>;
}

export interface GlobalOptions {
  server?: string;
  json: boolean;
}

/** JSON whenever `--json` is given or stdout is not a terminal (ADR-0003, "CLI"). */
export function shouldRenderJson(context: CliContext, options: GlobalOptions): boolean {
  return options.json || !context.isTty;
}

export function writeJson(context: CliContext, payload: unknown): void {
  context.stdout(JSON.stringify(payload, null, 2) + "\n");
}

export function writeWarning(context: CliContext, message: string): void {
  context.stderr("warning: " + message + "\n");
}
