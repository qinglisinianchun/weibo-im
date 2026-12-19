import { createHash } from "node:crypto";
import { rasterContentType } from "@/domain/im/image-format";
import type { UploadKind } from "@/domain/im/upload";
import type { ConversationKey } from "@/types/api";
import { UpstreamProtocolError } from "./errors";
import { checkBusinessError } from "./protocol";
import { fetchUpstreamJson } from "./service";

const UPLOAD_URL = "https://api.weibo.com/webim/uploadx.json?source=209678993";

function uploadedFid(payload: unknown): string {
  checkBusinessError(payload);
  const { fid } = payload as Record<string, unknown>;
  if (typeof fid === "string" && /^[a-zA-Z0-9_.-]{1,256}$/.test(fid)) return fid;
  if (typeof fid === "number" && Number.isSafeInteger(fid) && fid > 0) return String(fid);
  throw new UpstreamProtocolError("Weibo did not return an attachment identifier");
}

export async function uploadAttachment(
  cookie: string,
  conversation: ConversationKey,
  kind: UploadKind,
  file: File
): Promise<string> {
  const [type, id] = conversation.split(":");
  if (kind === "image") {
    // WebIM's pasted-image upload accepts a named blob bound directly to the recipient.
    const body = new FormData();
    // Official clients recognize an APNG in this upload as an image under its PNG filename and MIME.
    if (/\.apng$/i.test(file.name) && rasterContentType(new Uint8Array(await file.arrayBuffer())) === "image/apng") {
      body.append("blob", file.slice(0, file.size, "image/png"), file.name.slice(0, -5) + ".png");
    } else {
      body.append("blob", file, file.name);
    }
    const url = `${UPLOAD_URL}&${type === "group" ? "gid" : "uid"}=${id}`;
    return uploadedFid(await fetchUpstreamJson(url, cookie, 120_000, body));
  }

  const hash = createHash("md5");
  const reader = file.stream().getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  const checksum = hash.digest("hex");
  const initBody = new URLSearchParams({
    source: "209678993",
    type: "dm_attachment_default",
    extprops: JSON.stringify({ uploadType: type === "group" ? 3 : 1, recipientId: id }),
    name: file.name,
    length: String(file.size),
    md5: checksum,
    check: checksum,
  });
  const init = await fetchUpstreamJson("https://api.weibo.com/webim/fileplatform/init.json", cookie, 15_000, initBody);
  checkBusinessError(init);
  const { fileToken, length } = init as Record<string, unknown>;
  const chunkSize = Number(length) * 1024;
  if (typeof fileToken !== "string" || !fileToken || !Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new UpstreamProtocolError("Weibo did not initialize the file upload");
  }

  const chunks = Math.ceil(file.size / chunkSize);
  let response: unknown;
  for (let chunk = 0; chunk < chunks; chunk++) {
    const offset = chunk * chunkSize;
    const body = new FormData();
    body.set("source", "209678993");
    body.set("name", file.name);
    body.set("chunk", String(chunk));
    body.set("chunks", String(chunks));
    body.set("filetoken", fileToken);
    body.set("startloc", String(offset));
    body.set("selectId", id);
    body.set("file", file.slice(offset, offset + chunkSize, file.type), file.name);
    response = await fetchUpstreamJson(`${UPLOAD_URL}&is_chunk=1`, cookie, 120_000, body);
    checkBusinessError(response);
  }
  return uploadedFid(response);
}
