// Run from the repository root. With a stable tag, require a dated, finalized section.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const read = file => readFileSync(file, "utf8");
const { version } = JSON.parse(read("package.json"));
const tag = process.argv[2];
const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
if (!releaseVersion.test(version) || (tag !== undefined && tag !== "v" + version)) {
  throw new Error(`Expected a release version and matching tag v${version}`);
}
const metadata = JSON.parse(execFileSync("cargo", [
  "metadata", "--no-deps", "--locked", "--format-version", "1", "--manifest-path", "src-tauri/Cargo.toml",
], { encoding: "utf8" }));
if (metadata.packages.find(pkg => pkg.name === "weibo-im")?.version !== version ||
    JSON.parse(read("src-tauri/tauri.conf.json")).version !== undefined) {
  throw new Error("Keep package.json and Cargo.toml in sync. Tauri inherits the Cargo version.");
}
const lockedPackages = read("src-tauri/Cargo.lock").split(/^\[\[package\]\]$/m);
const appEntry = lockedPackages.find(entry => /^name = "weibo-im"$/m.test(entry));
if (appEntry?.match(/^version = "([^"]+)"$/m)?.[1] !== version) {
  throw new Error("Refresh the weibo-im package version in src-tauri/Cargo.lock");
}
const sections = read("CHANGELOG.md").split(/^## /m).slice(1);
const matches = sections.filter(section => {
  const heading = section.split("\n", 1)[0].trimEnd();
  return heading === version + "（待发布）" ||
    (heading.startsWith(version + " - ") && /^\d{4}-\d{2}-\d{2}$/.test(heading.slice(version.length + 3)));
});
if (matches.length !== 1) throw new Error(`Expected one CHANGELOG section for ${version}`);
if (tag && !matches[0].startsWith(version + " - ")) {
  throw new Error(`Finalize and date the CHANGELOG section before tagging ${tag}`);
}
const notes = matches[0].slice(matches[0].indexOf("\n") + 1).trim();
if (!/^- \S/m.test(notes)) throw new Error(`No release notes for ${version}`);
if (process.argv.includes("--downloads")) {
  if (!tag || !process.env.GITHUB_REPOSITORY) throw new Error("Download links require a tag and GITHUB_REPOSITORY");
  const base = `https://github.com/${process.env.GITHUB_REPOSITORY}/releases/download/${tag}`;
  console.log(`## 下载安装包

| 电脑 | 下载 |
| --- | --- |
| Windows · Intel 或 AMD 64 位处理器 | [下载 Windows x64 安装包](${base}/Weibo-IM-Windows-x64.exe) |
| Windows · ARM 处理器（如骁龙） | [下载 Windows ARM64 安装包](${base}/Weibo-IM-Windows-arm64.exe) |
| Mac · Apple 芯片（M 系列） | [下载 Apple 芯片版 DMG](${base}/Weibo-IM-macOS-arm64.dmg) |
| Mac · Intel 处理器 | [下载 Intel 版 DMG](${base}/Weibo-IM-macOS-x86_64.dmg) |

Windows 可以在「设置 → 系统 → 系统信息」查看「系统类型」。Mac 可以在苹果菜单 →「关于本机」查看芯片。[下载 SHA-256 校验清单](${base}/SHA256SUMS)

[Windows 启动失败？](https://github.com/${process.env.GITHUB_REPOSITORY}/blob/main/docs/windows-startup-feedback.md)
`);
}
console.log(notes);
