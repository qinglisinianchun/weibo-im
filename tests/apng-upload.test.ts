import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/weibo/send/route";
import { uploadAttachment } from "@/server/weibo/upload";
import { animationFixture } from "./fixtures/animated-image";

const apng = new Uint8Array(animationFixture("apng"));
const png = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a94AAAAASUVORK5CYII=", "base64",
));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function send(conversationKey: string, kind: "image" | "file", file: File) {
  vi.stubEnv("WEIBO_ACCOUNT_ID", "19");
  vi.stubEnv("WEIBO_COOKIE", "fictional");
  const body = new FormData();
  body.set("accountId", "uid:19");
  body.set("conversationKey", conversationKey);
  body.set("kind", kind);
  body.set("file", file);
  return POST(new NextRequest("http://localhost/api/weibo/send", {
    method: "POST", headers: { origin: "http://localhost", host: "localhost" }, body,
  }));
}

it.each(["group:101", "dm:303"])("sends a mixed-case APNG without a MIME as an image to %s", async target => {
  const [kind, id] = target.split(":");
  const group = kind === "group";
  const file = new File([apng], "red.blue.ApNg");
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ fid: "123" }))
    .mockResolvedValueOnce(Response.json(group ? { mid: "222", gid: id } : { id: "222", recipient_id: id }));
  vi.stubGlobal("fetch", upstream);

  expect((await send(target, "image", file)).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(2);
  const [[uploadUrl, upload], [sendUrl, message]] = upstream.mock.calls;
  expect(new URL(String(uploadUrl)).searchParams.get(group ? "gid" : "uid")).toBe(id);
  const blob = (upload!.body as FormData).get("blob") as File;
  expect(blob.name).toBe("red.blue.png");
  expect(blob.type).toBe("image/png");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(apng);
  expect(file.name).toBe("red.blue.ApNg");
  expect(file.type).toBe("");
  expect(String(sendUrl)).toContain(group ? "groupchat/send_message.json" : "direct_messages/new.json");
  const form = message!.body as URLSearchParams;
  expect(form.get(group ? "id" : "uid")).toBe(id);
  expect(form.get("media_type")).toBe("1");
  expect(form.get("fids")).toBe("123");
});

it.each(["group:101", "dm:303"])("preserves the original APNG throughout a file attachment send to %s", async target => {
  const [kind, id] = target.split(":");
  const group = kind === "group";
  const file = new File([apng], "red.blue.ApNg", { type: "image/apng" });
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ fileToken: "token", length: 1 }))
    .mockResolvedValueOnce(Response.json({ fid: "123" }))
    .mockResolvedValueOnce(Response.json(group ? { mid: "222", gid: id } : { id: "222", recipient_id: id }));
  vi.stubGlobal("fetch", upstream);
  expect((await send(target, "file", file)).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(3);
  const [[initUrl, init], [chunkUrl, chunk], [, message]] = upstream.mock.calls;
  expect(String(initUrl)).toContain("/fileplatform/init.json");
  const initForm = init!.body as URLSearchParams;
  expect(initForm.get("name")).toBe(file.name);
  expect(JSON.parse(initForm.get("extprops")!)).toMatchObject({ uploadType: group ? 3 : 1, recipientId: id });
  expect(new URL(String(chunkUrl)).searchParams.get("is_chunk")).toBe("1");
  const body = chunk!.body as FormData;
  expect(body.get("name")).toBe(file.name);
  expect(body.get("selectId")).toBe(id);
  const part = body.get("file") as File;
  expect(part.name).toBe(file.name);
  expect(part.type).toBe(file.type);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(apng);
  const form = message!.body as URLSearchParams;
  expect(form.get(group ? "content" : "text")).toBe(file.name);
  expect(form.get(group ? "id" : "uid")).toBe(id);
  expect(form.get("media_type")).toBe("5");
});

it.each([
  { name: "still.png", type: "image/png", bytes: png },
  { name: "already.png", type: "application/octet-stream", bytes: apng },
  { name: "still.apng", type: "image/apng", bytes: png },
  { name: "wrong.apng", type: "image/apng", bytes: new Uint8Array(animationFixture("gif")) },
])("preserves an unqualified image upload for $name", async ({ name, type, bytes }) => {
  const file = new File([bytes], name, { type });
  const read = vi.spyOn(file, "arrayBuffer");
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ fid: "123" }));
  vi.stubGlobal("fetch", upstream);
  await uploadAttachment("fictional", "group:101", "image", file);
  if (!name.endsWith(".apng")) expect(read).not.toHaveBeenCalled();
  const part = (upstream.mock.calls[0][1]!.body as FormData).get("blob") as File;
  expect(part.name).toBe(name);
  expect(part.type).toBe(type);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes);
});
