import { getServerSession } from "@/server/weibo/session";
import { z } from "zod";
import {
  appendChunk,
  cancel,
  commit,
  findJob,
  preview,
  requireAccount,
  startExport,
  startImport,
  status,
} from "@/server/backup/jobs";
import { limits } from "@/server/backup/protocol";
import { historyPage, historyThreads, offlineResource, saveResource } from "@/server/backup/history";

export const dynamic = "force-dynamic";
const pass = z.string().max(1024).default("");
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("export"), password: pass, fill: z.boolean() }),
  z.object({ action: z.literal("import") }),
  z.object({ action: z.literal("preview"), id: z.uuid(), size: z.number().int().positive(), password: pass }),
  ...(["status", "commit", "cancel"] as const).map((action) =>
    z.object({ action: z.literal(action), id: z.uuid() }),
  ),
  z.object({ action: z.literal("threads") }),
  z.object({ action: z.literal("save"), digest: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({
    action: z.literal("history"),
    thread: z
      .string()
      .regex(/^(group|dm):[1-9]\d{0,31}$/)
      .nullable(),
    query: z.string().max(200),
    before: z
      .string()
      .regex(/^\d{1,19}$/)
      .nullable(),
    target: z
      .string()
      .regex(/^\d{1,19}$/)
      .nullable(),
  }),
]);
async function body(request: Request, max: number) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("缺少请求内容");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((length += value.length) > max) {
      await reader.cancel();
      throw new Error("请求过大");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, length);
}
export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const account = request.headers.get("x-backup-account") ?? "";
  if (request.headers.get("origin") !== "http://" + request.headers.get("host"))
    return new Response(null, { status: 403 });
  try {
    requireAccount(account);
    if (request.headers.get("content-type") === "application/octet-stream") {
      const job = findJob(account, request.headers.get("x-backup-job") ?? "");
      return Response.json(
        await appendChunk(
          job,
          Number(request.headers.get("x-backup-offset")),
          await body(request, limits.uploadChunk),
        ),
        { headers },
      );
    }
    const cmd = command.parse(JSON.parse((await body(request, 8192)).toString("utf8")));
    let result;
    switch (cmd.action) {
      case "export":
        result = await startExport(account, cmd.password, cmd.fill);
        break;
      case "import":
        result = await startImport(account);
        break;
      case "save":
        result = await saveResource(account, cmd.digest);
        break;
      case "threads":
        result = historyThreads(account);
        break;
      case "history":
        result = historyPage(account, cmd);
        break;
      case "preview":
        result = preview(findJob(account, cmd.id), cmd.size, cmd.password);
        break;
      case "commit":
        result = await commit(findJob(account, cmd.id));
        break;
      case "cancel":
        await cancel(findJob(account, cmd.id));
        result = { ok: true };
        break;
      default:
        result = status(findJob(account, cmd.id));
    }
    return Response.json(result, { headers });
  } catch (e) {
    return Response.json(
      {
        error: e instanceof Error && !(e instanceof z.ZodError) ? e.message.slice(0, 200) : "无效的备份请求",
      },
      { status: 400, headers },
    );
  }
}

export function GET(request: Request) {
  const url = new URL(request.url);
  try {
    if (request.headers.get("sec-fetch-site") === "cross-site") return new Response(null, { status: 403 });
    if (request.headers.get("x-backup-session") === "1") {
      return Response.json(
        { account: getServerSession()?.accountId ?? null },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const account = url.searchParams.get("account") ?? "";
    requireAccount(account);
    const digest = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(url.searchParams.get("resource"));
    return offlineResource(account, digest, request.headers.get("range"));
  } catch {
    return new Response(null, { status: 404 });
  }
}
