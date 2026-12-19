// Reproducible authentication gate; no production app/session or real account is used.
import { mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
mkdirSync("src-tauri/runtime", { recursive: true }); // Tauri's resource glob requires the directory.
execFileSync("cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "--lib", "login"], { stdio: "inherit" });
execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "tests/desktop-login.test.ts", "tests/controller.test.ts", "tests/im-read-through.test.ts"], { stdio: "inherit" });
if (process.argv.includes("--native")) {
  if (!["darwin", "win32"].includes(process.platform)) throw new Error("The native login gate requires macOS or Windows with a GUI session.");
  execFileSync("cargo", ["run", "--manifest-path", "src-tauri/Cargo.toml", "--example", "login-isolation"], { stdio: "inherit" });
} else {
  console.log("Native WebView gate not run. Use pnpm test:login --native in a desktop GUI session before acceptance.");
}
