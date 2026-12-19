import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate, inflateRaw } from "node:zlib";
import type { ValidatedFileTarget } from "./validator";

// Fetch can finish a truncated gzip stream without checking its trailer. Keep
// the wire bytes until the declared length and each encoding have been checked.
export function requestAttachment(
  target: ValidatedFileTarget,
  options: { headers: Record<string, string>; signal: AbortSignal }
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = get(target.url, options, resolve);
    request.once("error", reject);
    request.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Unexpected protocol upgrade"));
    });
  });
}

export async function decodeAttachment(bytes: Buffer, encoding: string | undefined, limit: number) {
  if (!encoding) return bytes;
  const codings = encoding.toLowerCase().split(",").map(value => value.trim());
  // Match Node Fetch's opaque body handling for unrecognized encodings.
  if (codings.some(value => !["identity", "gzip", "x-gzip", "deflate", "br"].includes(value))) return bytes;

  const options = { maxOutputLength: limit };
  for (const coding of codings.reverse()) {
    if (coding === "gzip" || coding === "x-gzip") {
      bytes = await promisify(gunzip)(bytes, options);
    } else if (coding === "br") {
      bytes = await promisify(brotliDecompress)(bytes, options);
    } else if (coding === "deflate") {
      // Like Node Fetch, accept either zlib-wrapped or raw DEFLATE.
      const decompress = (bytes[0] & 15) === 8 ? inflate : inflateRaw;
      bytes = await promisify(decompress)(bytes, options);
    }
  }
  return bytes;
}
