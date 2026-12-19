import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, lstatSync, readlinkSync, realpathSync, chmodSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const windows = process.platform === "win32";
const arch = windows ? process.env.WEIBO_WINDOWS_ARCH || process.arch : process.arch;
const bundledNode = windows && arch !== process.arch ? process.env.WEIBO_WINDOWS_NODE : process.execPath;
if (!bundledNode) throw new Error("Set WEIBO_WINDOWS_NODE to the matching official Windows Node binary");
const nodeName = windows ? "node.exe" : "node";
if ((!windows && process.platform !== "darwin") || !["arm64", "x64"].includes(arch)) {
  throw new Error("Use a macOS or Windows arm64 or x64 Node distribution to build the desktop runtime.");
}
const machoArch = process.arch === "x64" ? "x86_64" : "arm64";
// The payload carries this very binary, so a Node linked against libnode or Homebrew dylibs
// produces a bundle that only runs on the build machine. Homebrew builds set node_shared.
if (process.config.variables.node_shared) {
  throw new Error(`Refusing to bundle a dynamically linked Node (${process.execPath}); use an official self-contained build.`);
}
if (windows && lstatSync("node_modules/next").isSymbolicLink()) {
  throw new Error("Windows packaging requires a clean hoisted install; see docs/desktop-development.md");
}
const root = process.cwd();
const runtime = path.join(root, "src-tauri/runtime");
const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
rmSync(runtime, { recursive: true, force: true });
rmSync(path.join(root, ".next/standalone"), { recursive: true, force: true });
execFileSync(process.execPath, ["scripts/build-cli.mjs"], { stdio: "inherit" });
execFileSync(process.execPath, ["node_modules/next/dist/bin/next", "build"], { stdio: "inherit" });
mkdirSync(runtime, { recursive: true });
// Next traces runtime filesystem expressions conservatively. Ship only the compiled server,
// its dependencies and the single workspace template that the Agent reads at runtime.
const server = path.join(runtime, "server");
mkdirSync(server, { recursive: true });
// Native optional dependencies can be installed for more than one architecture on a build host.
function includeServerFile(source) {
  if (windows && lstatSync(source).isSymbolicLink()) {
    const target = realpathSync(source);
    const allowed = [path.join(root, "node_modules"), path.join(root, ".next", "standalone")];
    if (!allowed.some(base => target.startsWith(base + path.sep))) {
      throw new Error(`Standalone dependency link escapes the build: ${source}`);
    }
  }
  if (!windows || !source.includes(path.sep + "@img" + path.sep)) return true;
  const name = source.split(path.sep + "@img" + path.sep)[1].split(path.sep)[0];
  return !name.startsWith("sharp-") || name === `sharp-win32-${arch}` || name === `sharp-libvips-win32-${arch}`;
}
for (const entry of [".next", "node_modules", "package.json", "server.js"]) {
  cpSync(path.join(".next/standalone", entry), path.join(server, entry), { recursive: true, dereference: windows, verbatimSymlinks: !windows, filter: includeServerFile });
}
if (windows) {
  // Next traces the native addon but misses the DLLs it loads through the Windows loader.
  const nativeImagePackage = path.join("node_modules", "@img", "sharp-win32-" + arch);
  cpSync(nativeImagePackage, path.join(server, nativeImagePackage), { recursive: true });
}
const template = "resources/agent-workspace/AGENTS.md";
mkdirSync(path.dirname(path.join(server, template)), { recursive: true });
cpSync(path.join(".next/standalone", template), path.join(server, template));
cpSync(".next/static", path.join(runtime, "server/.next/static"), { recursive: true });
cpSync("public", path.join(runtime, "server/public"), { recursive: true });
cpSync(bundledNode, path.join(runtime, nodeName));
chmodSync(path.join(runtime, nodeName), 0o755);
cpSync(path.join(path.dirname(bundledNode), windows ? "LICENSE" : "../LICENSE"), path.join(runtime, "NODE-LICENSE"));
cpSync("scripts/desktop-launcher.cjs", path.join(runtime, "launcher.cjs"));
copyCli();
execFileSync(process.execPath, ["scripts/build-acp-bridges.mjs", path.join(runtime, "acp")], { stdio: "inherit" });
const manifest = {
  revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length > 0,
  buildId: readFileSync(".next/BUILD_ID", "utf8").trim(),
  // Surfaced in the app's corner so a running window can be told apart from an older copy at a
  // glance — the failure mode that cost a whole review round was two builds looking identical.
  builtAt: new Date().toISOString(),
  commitAt: execFileSync("git", ["show", "-s", "--format=%cI", "HEAD"], { encoding: "utf8" }).trim(),
  node: process.version,
  nodeEngines: packageJson.engines.node,
  platform: `${process.platform}-${arch}`,
  files: {},
};
const sessionFile = process.env.WEIBO_SESSION_FILE || ".local/weibo-session.json";
const privateCookie = process.env.WEIBO_COOKIE || (existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")).cookie : undefined);
function inventory(directory) {
  for (const entry of readdirSync(directory)) {
    const filename = path.join(directory, entry);
    if ([".local", ".git", "weibo-session.json", "weibo-mock-data.json"].includes(entry) || entry.startsWith(".env")) {
      throw new Error(`Private file entered desktop payload: ${path.relative(runtime, filename)}`);
    }
    if (lstatSync(filename).isSymbolicLink()) {
      if (windows) throw new Error("Windows runtime contains a link: install dependencies with pnpm --config.node-linker=hoisted install --frozen-lockfile");
      if (!realpathSync(filename).startsWith(`${runtime}${path.sep}`)) throw new Error("Symlink escapes desktop payload");
      manifest.files[path.relative(runtime, filename).split(path.sep).join("/")] = `symlink:${readlinkSync(filename)}`;
    } else if (lstatSync(filename).isDirectory()) inventory(filename);
    else {
      let bytes = readFileSync(filename);
      // The manifest describes the exact bytes that ship, including nested Developer ID seals.
      if (!windows && bytes.length >= 4 &&
          ["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf", "bebafeca", "bfbafeca"].includes(bytes.subarray(0, 4).toString("hex")) &&
          execFileSync("file", ["-b", filename], { encoding: "utf8" }).includes("Mach-O")) {
        execFileSync("lipo", [filename, "-verify_arch", machoArch], { stdio: "inherit" });
        if (process.env.APPLE_SIGNING_IDENTITY) {
          const jit = path.basename(filename) === "node";
          execFileSync("codesign", ["--force", "--options", "runtime", "--timestamp",
            ...(jit ? ["--entitlements", "src-tauri/runtime-entitlements.plist"] : []),
            "--sign", process.env.APPLE_SIGNING_IDENTITY, filename], { stdio: "inherit" });
          bytes = readFileSync(filename);
        }
      }
      if (windows && /\.(?:dll|exe|node)$/i.test(filename)) {
        const pe = bytes.readUInt32LE(0x3c);
        if (bytes.toString("ascii", pe, pe + 4) !== "PE\0\0" ||
            bytes.readUInt16LE(pe + 4) !== (arch === "arm64" ? 0xaa64 : 0x8664)) {
          throw new Error(`Native file does not match Windows ${arch}: ${path.relative(runtime, filename)}`);
        }
      }
      if (privateCookie && bytes.includes(Buffer.from(privateCookie))) throw new Error("Credential entered payload");
      manifest.files[path.relative(runtime, filename).split(path.sep).join("/")] = createHash("sha256").update(bytes).digest("hex");
    }
  }
}
inventory(runtime);
writeFileSync(path.join(runtime, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`Desktop payload: ${manifest.buildId}; ${Object.keys(manifest.files).length} files`);

// The CLI bundle and its shim land on agent PATHs as runtime/cli (ADR-0003 D6, D10). The shim
// runs the bundle with ../node, so it only works from inside the payload layout.
function copyCli() {
  const destination = path.join(runtime, "cli");
  mkdirSync(destination);
  for (const name of ["cli.cjs", windows ? "weibo-im.cmd" : "weibo-im"]) {
    cpSync(path.join("dist/cli", name), path.join(destination, name));
    chmodSync(path.join(destination, name), 0o755);
  }
}
