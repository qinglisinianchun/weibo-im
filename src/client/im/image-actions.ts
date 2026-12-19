import { invoke, isTauri } from "@tauri-apps/api/core";
import { rasterContentType } from "@/domain/im/image-format";
import { originalMessageImageUrl, weiboFileUrl } from "@/domain/im/message";
import type { MessageImageSource } from "@/domain/im/message-image";
import { isSupportedImage, MAX_IMAGE_BYTES } from "@/domain/im/upload";
import { messageImageUrl } from "./message-image";

async function clipboardPng(original: Blob): Promise<Blob> {
  if (original.type === "image/png") return original;

  const objectUrl = URL.createObjectURL(original);
  const canvas = document.createElement("canvas");
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法复制这张图片");
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("图片转换失败")), "image/png");
    });
  } finally {
    canvas.width = canvas.height = 0;
    URL.revokeObjectURL(objectUrl);
  }
}

export async function prepareClipboardImage(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("图片加载失败");
  const bytes = await response.arrayBuffer();
  const mime = rasterContentType(new Uint8Array(bytes));
  return new Blob([bytes], { type: mime || response.headers.get("content-type") || "" });
}

export async function copyMessageImage(original: Blob): Promise<void> {
  const mime = original.type;
  if (/^image\/(?:gif|webp|apng|png|jpeg)$/.test(mime) && isTauri() && /Mac/i.test(navigator.platform)) {
    await invoke("copy_original_image", await original.arrayBuffer());
    return;
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("当前窗口无法复制图片");
  }
  if (mime === "image/gif" || mime === "image/webp" || mime === "image/apng") {
    // Rich-text destinations can consume an embedded original without a session or a network URL.
    // Browsers that expose the original pasteboard format can additionally offer it directly.
    const html = new Promise<Blob>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Blob([`<img src="${reader.result}">`], { type: "text/html" }));
      reader.onerror = () => reject(new Error("无法读取原图"));
      reader.readAsDataURL(original);
    });
    const representations: Record<string, Blob | Promise<Blob>> = { "text/html": html };
    if (ClipboardItem.supports?.(mime)) representations[mime] = original;
    await navigator.clipboard.write([new ClipboardItem(representations)]);
    return;
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": clipboardPng(original) })]);
}

function originalImage(src: string): File | { fid: string } | undefined {
  if (src.startsWith("https://") && src.length <= 4096 && URL.canParse(src)) {
    const url = new URL(src);
    if (url.origin !== "https://upload.api.weibo.com" && url.origin !== "https://api.weibo.com") return;
    if (url.username || url.password || url.pathname !== "/2/mss/msget") return;
    const ids = url.searchParams.getAll("fid");
    if (ids.length === 1 && /^[a-zA-Z0-9_.-]{1,256}$/.test(ids[0])) return { fid: ids[0] };
    return;
  }
  const prefix = /^data:image\/(?:gif|webp|apng|png);base64,/i.exec(src);
  if (!prefix || src.length - prefix[0].length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return;
  let binary: string;
  try { binary = atob(src.slice(prefix[0].length)); } catch { return; }
  if (binary.length > MAX_IMAGE_BYTES) return;
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  const type = rasterContentType(bytes);
  if (type !== "image/gif" && type !== "image/webp" && type !== "image/apng") return;
  return new File([bytes], "image." + type.slice(6), { type });
}

function comparable(text: string) {
  return text.trim().replace(/\s+/g, " ");
}

// In an inert template innerText has no layout. These boundaries stand for whitespace
// during comparison only, so the clipboard still determines tabs and line breaks.
const textBoundaries = [
  "br,p,div,li,pre,figure,figcaption,blockquote,h1,h2,h3,h4,h5,h6",
  "section,article,aside,main,nav,header,footer,address,hr,dl,dt,dd,ol,ul",
  "table,caption,tr,th,td",
].join(",");

/** Only compare inert text. Keep the actual whitespace from the plain representation. */
function selectedCaption(content: DocumentFragment, image: HTMLImageElement, plain: string) {
  if (!plain.trim()) return;
  for (const node of content.querySelectorAll<HTMLElement>("*")) {
    const style = node.style;
    if (node.matches("script,style,noscript,template,title,iframe,object,textarea,select,svg,math,[hidden],[aria-hidden=true]") ||
        style?.display === "none" || style?.visibility === "hidden" || style?.visibility === "collapse" ||
        style?.opacity === "0" || style?.contentVisibility === "hidden") {
      node.remove();
    } else if (node.matches(textBoundaries) || style?.display === "block") {
      node.before("\n");
      if (node.nodeName !== "BR") node.after("\n");
    }
  }
  if (!content.contains(image)) return;
  const range = content.ownerDocument.createRange();
  range.selectNodeContents(content);
  range.setEndBefore(image);
  const before = range.toString();
  range.selectNodeContents(content);
  range.setStartAfter(image);
  const after = range.toString();
  if (!before.trim() && !after.trim()) return;
  if (comparable(plain) === comparable(before + after)) return plain;

  // Some browsers splice alt into text/plain. Locate it by image position, even if the
  // same words also occur in the caption. Never remove arbitrary matching lines.
  const alt = image.getAttribute("alt")?.trim();
  if (!alt) return;
  let offset = 0;
  for (const [word] of before.matchAll(/\S+/g)) {
    while (/\s/.test(plain.charAt(offset))) offset++;
    if (!plain.startsWith(word, offset)) return;
    offset += word.length;
  }
  const start = plain.indexOf(alt, offset);
  if (start < 0 || comparable(plain.slice(0, start)) !== comparable(before)) return;
  const tail = plain.slice(start + alt.length);
  if (comparable(tail) !== comparable(after)) return;
  // A separate figcaption starts on a new line relative to the image.
  if (start === 0 && content.querySelector("figcaption")) return tail.replace(/^\r?\n/, "");
  return plain.slice(0, start) + tail;
}

/** The template stays detached. Only a validated file ID can trigger a download. */
export function pastedImage(data: DataTransfer) {
  const { files } = data;
  if (files.length > 1) return;
  const html = data.getData("text/html");
  if (!html || html.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 8192) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const images = template.content.querySelectorAll("img");
  if (images.length !== 1) return;
  const image = images[0];
  const original = originalImage(image.getAttribute("src") ?? "");
  const useOriginal = original instanceof File || !files.length || files[0].type === "image/png";
  const attachment = useOriginal && original ? original : files[0];
  if (!attachment || (attachment instanceof File && !isSupportedImage(attachment))) return;
  return { attachment, caption: selectedCaption(template.content, image, data.getData("text/plain")) };
}

export async function fetchPastedImage(fid: string, accountId: string, signal: AbortSignal): Promise<File> {
  const url = originalMessageImageUrl(weiboFileUrl(fid));
  const response = await fetch(messageImageUrl({ kind: "url", url }, accountId), { signal });
  if (response.status === 401) throw new Error("微博登录已失效，请重新登录后再粘贴。");
  if (response.status === 409) throw new Error("账号已切换，请在当前账号重新复制图片。");
  if (!response.ok) throw new Error("无法读取微博原图，请从网页保存原图后添加。");
  const bytes = await response.arrayBuffer();
  const type = rasterContentType(new Uint8Array(bytes));
  if (!type || !bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("微博原图的格式或大小不支持。");
  return new File([bytes], "image." + type.slice(6), { type });
}

async function requestImageAction(source: MessageImageSource, accountId: string, action: "saveImage" | "openImage") {
  const response = await fetch("/api/file", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, source, accountId }),
  });
  const result = await response.json();
  if (!response.ok || result.ok !== true) {
    throw new Error(result.error?.message || (action === "saveImage" ? "图片保存失败" : "无法打开原图"));
  }
  return result;
}

export async function openOriginalMessageImage(source: MessageImageSource, accountId: string): Promise<void> {
  await requestImageAction(source, accountId, "openImage");
}

export async function saveMessageImage(source: MessageImageSource, accountId: string): Promise<string> {
  const result = await requestImageAction(source, accountId, "saveImage");
  if (typeof result.file?.filename !== "string") throw new Error("图片保存失败");
  return result.file.filename;
}
