/** These signatures select a representation. Pixel decoding stays in the image renderer. */
export function rasterContentType(bytes: Uint8Array): string | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 6) {
    const signature = String.fromCharCode(...bytes.subarray(0, 6));
    if (signature === "GIF89a" || signature === "GIF87a") return "image/gif";
  }
  if (bytes.length >= 12 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) return "image/webp";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length < 8 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return;
  // APNG requires acTL before the first IDAT. Never scan compressed pixel data for chunk names.
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (length > bytes.length - offset - 12 || type === 0x49444154) break;
    if (type === 0x6163544c && length === 8 && view.getUint32(offset + 8) > 0) return "image/apng";
    offset += length + 12;
  }
  return "image/png";
}
