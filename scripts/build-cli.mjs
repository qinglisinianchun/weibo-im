#!/usr/bin/env node
/**
 * Bundles the read-only CLI into a single dependency-free CommonJS file (ADR-0003, D6).
 * The shim next to it is what lands on PATH for agent sessions; it runs the bundle with
 * the Node binary shipped inside the app bundle rather than whatever `node` resolves to.
 */
import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(repositoryRoot, "dist", "cli");
const bundlePath = path.join(outputDirectory, "cli.cjs");
const shimPath = path.join(outputDirectory, "weibo-im");

const SHIM_CONTENT = `#!/bin/sh
directory=$(dirname "$0")
# The packaged payload puts its own Node one level up; a developer checkout has none,
# so fall back to whatever Node the caller's PATH provides.
if [ -x "$directory/../node" ]; then
  exec "$directory/../node" "$directory/cli.cjs" "$@"
fi
exec node "$directory/cli.cjs" "$@"
`;

async function main() {
  await fs.mkdir(outputDirectory, { recursive: true });

  const result = await build({
    entryPoints: [path.join(repositoryRoot, "src", "cli", "main.ts")],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    // Runtime dependencies are forbidden: anything that is not a Node built-in must be
    // inlined, so the bundle stays runnable from a directory with no node_modules.
    packages: "bundle",
    external: [],
    alias: { "@": path.join(repositoryRoot, "src") },
    banner: { js: "#!/usr/bin/env node" },
    legalComments: "none",
    minify: false,
    sourcemap: false,
    logLevel: "warning",
    metafile: true,
  });

  const externalImports = new Set();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const importRecord of output.imports ?? []) {
      if (importRecord.external) {
        externalImports.add(importRecord.path);
      }
    }
  }
  const nonBuiltinImports = [...externalImports].filter((name) => !name.startsWith("node:"));
  if (nonBuiltinImports.length > 0) {
    throw new Error(
      "CLI bundle must only require node: built-ins, found: " + nonBuiltinImports.join(", ")
    );
  }

  await fs.chmod(bundlePath, 0o755);
  await fs.writeFile(shimPath, SHIM_CONTENT, "utf8");
  await fs.chmod(shimPath, 0o755);
  await fs.writeFile(path.join(outputDirectory, "weibo-im.cmd"), [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    'set "node=node.exe"',
    'if exist "%~dp0..\\node.exe" set "node=%~dp0..\\node.exe"',
    '"%node%" "%~dp0cli.cjs" %*',
    "exit /b %errorlevel%",
    "",
  ].join("\r\n"));

  const stats = await fs.stat(bundlePath);
  process.stdout.write(
    "built dist/cli/cli.cjs (" + String(stats.size) + " bytes) and dist/cli/weibo-im\n"
  );
}

main().catch((error) => {
  process.stderr.write("build:cli failed: " + (error?.message ?? String(error)) + "\n");
  process.exitCode = 1;
});
