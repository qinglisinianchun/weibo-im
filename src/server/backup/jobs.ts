import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, open, readdir, rmdir } from "node:fs/promises";
import { linkSync, renameSync } from "node:fs";
import { resolveDatabasePath } from "@/server/store/db";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ZodError } from "zod";
import { backupDownloadDirectory } from "@/server/file-download/service";
import { getServerSession } from "@/server/weibo/session";
import { exportArchive, openStaging, validateArchive, type Operation } from "./archive";
import { mergeArchive, type MergeSummary } from "./merge";
import { limits, messageBody, type Manifest } from "./protocol";

type Phase = "upload" | "validating" | "preview" | "exporting" | "committing" | "done" | "error";
interface Job {
  id: string;
  account: string;
  dir: string;
  phase: Phase;
  label: string;
  abort: AbortController;
  offset: number;
  busy: boolean;
  touched: number;
  manifest?: Manifest;
  summary?: MergeSummary;
  filename?: string;
}
const store = globalThis as typeof globalThis & { weiboBackupJobs?: Map<string, Job> };
const jobs = (store.weiboBackupJobs ??= new Map<string, Job>());
const ttl = 15 * 60_000;

export function requireAccount(account: string) {
  const session = getServerSession();
  if (!session || session.accountId !== account) throw new Error("账号已切换或尚未登录，请重新打开备份");
  return session;
}

export function findJob(account: string, id: string) {
  requireAccount(account);
  const job = jobs.get(id);
  if (!job || job.account !== account) throw new Error("任务已过期，请重试");
  job.touched = Date.now();
  return job;
}

export function status(job: Job) {
  const m = job.manifest;
  return {
    id: job.id,
    phase: job.phase,
    label: job.label,
    offset: job.offset,
    summary: job.summary,
    filename: job.filename,
    backup: m && {
      account: m.account,
      period: m.period,
      version: m.version,
      source: m.source,
      exportedAt: m.exportedAt,
      count: m.count,
      threads: m.conversations.length,
      coverage: m.coverage,
      losses: m.losses,
    },
  };
}
export type BackupStatus = ReturnType<typeof status>;

function stagingRoot() {
  return path.join(path.dirname(resolveDatabasePath()), ".backup-staging");
}
// Each service owns only directories in its own data root. PID ownership lets another live
// service coexist, while a later launch can remove decrypted staging data left by a crash.
async function prepareStaging() {
  const root = stagingRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^(\d+)-([a-f0-9-]{36})-[a-zA-Z0-9]+$/.exec(entry.name);
    if (!entry.isDirectory() || !match || jobs.has(match[2])) continue;
    const pid = Number(match[1]);
    if (pid !== process.pid) {
      try {
        process.kill(pid, 0);
        continue;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue;
      }
    }
    await cleanFiles(path.join(root, entry.name), match[2]);
  }
  return root;
}

async function cleanFiles(dir: string, id: string) {
  // A sharing violation on Windows can outlive successful publication. Leave the
  // directory as a retry marker. Stale jobs must never block another operation.
  try {
    for (const entry of await readdir(dir)) {
      await rm(path.join(dir, entry), { force: true, maxRetries: 3 });
    }
    await rm(path.join(backupDownloadDirectory(), `.weibo-im-${id}.part`), { force: true });
    await rmdir(dir);
  } catch {
    /* Revisit this owned staging directory at the next start. */
  }
}
async function clean(job: Job) {
  if (job.dir) await cleanFiles(job.dir, job.id);
}
export async function cancel(job: Job) {
  job.abort.abort();
  if (!job.busy) {
    await clean(job);
    jobs.delete(job.id);
  }
}
async function create(account: string, phase: Phase) {
  requireAccount(account);
  for (const job of jobs.values()) {
    if (
      job.account !== account ||
      (!job.busy && Date.now() - job.touched > ttl) ||
      job.phase === "done" ||
      job.phase === "error"
    )
      await cancel(job);
  }
  if (jobs.size) throw new Error("另一个备份任务仍在进行，请先完成或取消");
  // Reserve synchronously before filesystem I/O to serialize concurrent starts.
  const id = randomUUID();
  const job: Job = {
    id,
    account,
    dir: "",
    phase,
    label: "",
    abort: new AbortController(),
    offset: 0,
    busy: true,
    touched: Date.now(),
  };
  jobs.set(id, job);
  try {
    job.dir = await mkdtemp(path.join(await prepareStaging(), `${process.pid}-${id}-`));
  } catch (error) {
    jobs.delete(id);
    throw error;
  } finally {
    job.busy = false;
  }
  const timer = setInterval(() => {
    if (!jobs.has(id)) clearInterval(timer);
    else if (!job.busy && Date.now() - job.touched > ttl) void cancel(job).catch(() => {});
  }, 60_000);
  timer.unref();
  return job;
}
function operation(job: Job): Operation {
  return {
    signal: job.abort.signal,
    check() {
      job.abort.signal.throwIfAborted();
      requireAccount(job.account);
    },
    progress(label) {
      job.label = label;
      job.touched = Date.now();
    },
  };
}
async function run(job: Job, fn: (op: Operation) => Promise<void>) {
  job.busy = true;
  try {
    await fn(operation(job));
  } catch (e) {
    const phase = job.phase;
    job.phase = "error";
    const code = (e as NodeJS.ErrnoException | null)?.code;
    const field =
      e instanceof ZodError
        ? e.issues[0]?.path.find((key) => typeof key === "string" && Object.hasOwn(messageBody.shape, key))
        : undefined;
    const systemError = typeof code === "string" && /^(?:E[A-Z]+|ERR_[A-Z_]+)$/.test(code);
    if (e instanceof ZodError) {
      job.label =
        (phase === "exporting" ? "本地聊天记录的字段格式无法转换" : "备份内容不符合协议") +
        (field ? "（" + String(field) + "）" : "");
    } else if (code === "ENOSPC") job.label = "磁盘空间不足，请释放空间后重试";
    else if (code === "EACCES" || code === "EPERM") job.label = "无法访问所需文件，请检查文件夹权限后重试";
    else if (systemError || e instanceof SyntaxError) job.label = "无法读取备份数据或写入文件";
    else
      job.label =
        e instanceof Error && /^[\u3400-\u9fff，。、：0-9a-zA-Z ]+$/.test(e.message)
          ? e.message.slice(0, 240)
          : "请检查备份文件和可用磁盘空间后重试";
    // Only stable classifications reach desktop.log. Never log data, credentials, paths or exception text.
    if (!job.abort.signal.aborted)
      console.warn(
        JSON.stringify({
          event: "backup_failed",
          phase,
          code: e instanceof ZodError ? "INVALID_FIELD" : systemError ? code : "FAILED",
          ...(field ? { field } : {}),
        }),
      );
  } finally {
    job.busy = false;
    if (job.abort.signal.aborted || job.phase !== "preview") await clean(job);
    if (job.abort.signal.aborted) jobs.delete(job.id);
  }
}
export async function startExport(account: string, password: string, fill: boolean) {
  const job = await create(account, "exporting");
  job.label = "正在读取本账号的聊天记录";
  void run(job, async (op) => {
    const directory = backupDownloadDirectory();
    await mkdir(directory, { recursive: true });
    // The temporary file shares the destination volume, including redirected Windows Downloads.
    const part = path.join(directory, `.weibo-im-${job.id}.part`);
    await exportArchive(part, requireAccount(account), password, fill, op);
    const check = openStaging(path.join(job.dir, "verify.sqlite"));
    try {
      job.manifest = await validateArchive(part, check, account, password, op);
    } finally {
      check.close();
    }
    const filename = `weibo-im-${new Date().toISOString().slice(0, 10)}-${job.id.slice(0, 8)}.zip`;
    const target = path.join(directory, filename);
    op.check();
    try {
      // No event-loop turn between the final account/cancel check and publication.
      linkSync(part, target);
      job.filename = filename;
    } catch (error) {
      if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      // exFAT and some redirected Downloads do not support hard links. An exclusive
      // directory gives same-volume rename a fresh destination without replacing user files.
      const folder = await mkdtemp(path.join(directory, "weibo-im-"));
      try {
        op.check();
        renameSync(part, path.join(folder, filename));
        job.filename = path.join(path.basename(folder), filename);
      } catch (publishError) {
        await rmdir(folder).catch(() => {});
        throw publishError;
      }
    }
    job.phase = "done";
    job.label = Object.values(job.manifest.losses ?? {}).some(Boolean)
      ? "备份已保存，部分内容未能完整迁移"
      : "已保存到下载文件夹";
  }).catch(() => {});
  return status(job);
}
export async function startImport(account: string) {
  const job = await create(account, "upload");
  return status(job);
}
export async function appendChunk(job: Job, offset: number, data: Uint8Array) {
  if (
    job.phase !== "upload" ||
    job.busy ||
    offset !== job.offset ||
    data.length > limits.uploadChunk ||
    offset + data.length > limits.archive
  )
    throw new Error("上传偏移或文件大小无效，请重新选择文件");
  job.busy = true;
  try {
    const file = await open(path.join(job.dir, "archive.zip"), offset === 0 ? "wx" : "r+", 0o600);
    try {
      let written = 0;
      while (written < data.length) {
        const part = await file.write(data, written, data.length - written, offset + written);
        if (!part.bytesWritten) throw new Error("无法写入临时文件");
        written += part.bytesWritten;
      }
      job.offset += written;
    } finally {
      await file.close();
    }
  } finally {
    job.busy = false;
    if (job.abort.signal.aborted) await cancel(job);
  }
  return status(job);
}
export function preview(job: Job, size: number, password: string) {
  if (job.phase !== "upload" || job.busy || !size || size !== job.offset) throw new Error("文件上传未完成");
  job.phase = "validating";
  job.label = "正在校验整个备份";
  void run(job, async (op) => {
    const stage = openStaging(path.join(job.dir, "stage.sqlite"));
    try {
      job.manifest = await validateArchive(
        path.join(job.dir, "archive.zip"),
        stage,
        job.account,
        password,
        op,
      );
      op.check();
      job.summary = mergeArchive(stage, job.manifest, false, op);
      job.phase = "preview";
      job.label = "预览完成";
    } finally {
      stage.close();
    }
  }).catch(() => {});
  return status(job);
}

export async function commit(job: Job) {
  if (job.phase !== "preview" || job.busy || !job.manifest || !job.summary) throw new Error("需要先完成预览");
  const manifest = job.manifest;
  job.phase = "committing";
  await run(job, async (op) => {
    const stage = new DatabaseSync(path.join(job.dir, "stage.sqlite"), { readOnly: true });
    try {
      job.summary = mergeArchive(stage, manifest, true, op);
    } finally {
      stage.close();
    }
    job.phase = "done";
    job.label = "导入完成，可打开本地历史";
  });
  return status(job);
}
