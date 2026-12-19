import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { WeiboApiError } from "@/server/weibo/errors";

const run = promisify(execFile);

// Fixed programs only. Pass the suggested basename or selected path as data,
// never as program text. JSON preserves spaces, Unicode and cancellation.
const macDialog = String.raw`
ObjC.import("AppKit");
function run() {
  const env = $.NSProcessInfo.processInfo.environment;
  const name = env.objectForKey("WEIBO_DIALOG_VALUE");
  const app = $.NSApplication.sharedApplication;
  app.activateIgnoringOtherApps(true);
  if (ObjC.unwrap(env.objectForKey("WEIBO_DIALOG_MODE")) === "replace") {
    const alert = $.NSAlert.alloc.init;
    alert.messageText = "\u786e\u8ba4\u66ff\u6362\u5f53\u524d\u6587\u4ef6\uff1f";
    alert.informativeText = name;
    alert.addButtonWithTitle("\u53d6\u6d88");
    alert.addButtonWithTitle("\u66ff\u6362");
    return JSON.stringify(Number(alert.runModal) === 1001);
  }
  const panel = $.NSSavePanel.savePanel;
  panel.canCreateDirectories = true;
  panel.extensionHidden = false;
  panel.nameFieldStringValue = name;
  return JSON.stringify(Number(panel.runModal) === 1 ? ObjC.unwrap(panel.URL.path) : null);
}
`;

const windowsDialog = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
if ($env:WEIBO_DIALOG_MODE -eq 'replace') {
  $answer = [System.Windows.Forms.MessageBox]::Show(
    $env:WEIBO_DIALOG_VALUE, '\u786e\u8ba4\u66ff\u6362\u5f53\u524d\u6587\u4ef6\uff1f', 'YesNo', 'Warning', 'Button2')
  ConvertTo-Json -Compress -InputObject ($answer -eq 'Yes')
} else {
  $dialog = [System.Windows.Forms.SaveFileDialog]::new()
  try {
    $dialog.AddExtension = $false
    $dialog.OverwritePrompt = $false
    $dialog.DereferenceLinks = $false
    $dialog.FileName = $env:WEIBO_DIALOG_VALUE
    if ($dialog.ShowDialog() -eq 'OK') {
      ConvertTo-Json -Compress -InputObject $dialog.FileName
    } else { 'null' }
  } finally { $dialog.Dispose() }
}
`;

export async function saveDialog(mode: "choose" | "replace", value: string): Promise<string | null | boolean> {
  const env = { NODE_ENV: process.env.NODE_ENV, WEIBO_DIALOG_MODE: mode, WEIBO_DIALOG_VALUE: value };
  try {
    let output: string;
    if (process.platform === "darwin") {
      const { HOME, TMPDIR, LANG } = process.env;
      output = (await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", macDialog], {
        env: { HOME, TMPDIR, LANG, ...env },
      })).stdout;
    } else if (process.platform === "win32") {
      const { SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramFiles } = process.env;
      if (!SystemRoot) throw new Error("Missing system directory");
      const executable = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      output = (await run(executable, [
        "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
        Buffer.from(windowsDialog, "utf16le").toString("base64"),
      ], {
        windowsHide: true,
        env: { SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramFiles, ...env },
      })).stdout;
    } else {
      throw new Error("Unsupported platform");
    }
    const result: unknown = JSON.parse(output);
    if (mode === "replace" && typeof result === "boolean") return result;
    if (mode === "choose" && (result === null || (typeof result === "string" && path.isAbsolute(result)))) {
      return result;
    }
  } catch {
    // Never return stderr, the environment or a selected path to the renderer.
  }
  throw new WeiboApiError("Save dialog unavailable", 500, "FILE_DIALOG_ERROR");
}
