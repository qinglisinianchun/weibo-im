import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFakeAgentProfiles } from "../../fixtures/agent-profiles";

const FIXTURE_RELATIVE_PATH = path.join("tests", "fixtures", "fake-acp-agent.mjs");

/** Walks up from the working directory until the fixture shows up, so the cwd may be a subdir. */
function locateFixture(): string {
  let directory = process.cwd();
  for (;;) {
    const candidate = path.join(directory, FIXTURE_RELATIVE_PATH);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(
        `Could not find ${FIXTURE_RELATIVE_PATH} above ${process.cwd()}; run Playwright from the repository.`
      );
    }
    directory = parent;
  }
}

export interface FakeAgentRuntime {
  /** Value for `WEIBO_IM_DATA_DIR`; holds the agent workspace and the fake agent's state file. */
  dataDir: string;
}

/**
 * Playwright evaluates the config once in the runner and again in every worker process. The
 * wipe therefore has to happen exactly once per run: the runner marks the tree it prepared in
 * an environment variable, and the workers, which inherit that environment, reuse it instead
 * of deleting a runtime the dev server is already using.
 */
const PREPARED_ROOT_VARIABLE = "WEIBO_IM_E2E_AGENT_ROOT";

/**
 * Creates a throwaway runtime under the OS temp directory. The tree is removed on the first
 * load of a run so a run never replays sessions another run left behind.
 */
export function prepareFakeAgentRuntime(name = "weibo-im-e2e-agent"): FakeAgentRuntime {
  const fixturePath = locateFixture();
  const root = path.join(os.tmpdir(), name);
  if (process.env[PREPARED_ROOT_VARIABLE] !== root) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const dataDir = path.join(root, "data");
  // The adapter runs with the agent workspace as its cwd; a missing cwd makes spawn fail with
  // ENOENT on the Node binary itself, which is a confusing way to learn the directory is gone.
  fs.mkdirSync(path.join(dataDir, "agent"), { recursive: true });

  if (process.env[PREPARED_ROOT_VARIABLE] !== root) {
    writeFakeAgentProfiles(dataDir, fixturePath);
    process.env[PREPARED_ROOT_VARIABLE] = root;
  }
  return { dataDir };
}
