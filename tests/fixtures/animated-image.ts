import { readFileSync } from "node:fs";
import path from "node:path";

/** Two solid-color GIF frames, 250 ms each. No external encoder or private media. */
export function animatedGif(): Uint8Array {
  const bytes: number[] = [...Buffer.from("GIF89a"), 64, 0, 48, 0, 0x80, 0, 0,
    240, 30, 30, 30, 60, 240,
    0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0];
  for (const color of [0, 1]) {
    bytes.push(0x21, 0xf9, 4, 0, 25, 0, 0, 0, 0x2c, 0, 0, 0, 0, 64, 0, 48, 0, 0, 2);
    const compressed: number[] = [];
    let bits = 0;
    let count = 0;
    function code(value: number) {
      bits |= value << count;
      count += 3;
      while (count >= 8) { compressed.push(bits & 255); bits >>= 8; count -= 8; }
    }
    for (let pixel = 0; pixel < 64 * 48; pixel++) { code(4); code(color); }
    code(5);
    if (count) compressed.push(bits & 255);
    for (let offset = 0; offset < compressed.length; offset += 255) {
      const block = compressed.slice(offset, offset + 255);
      bytes.push(block.length, ...block);
    }
    bytes.push(0);
  }
  bytes.push(0x3b);
  return new Uint8Array(bytes);
}

export const animationFormats = ["gif", "webp", "apng"] as const;
export function animationFixture(format: typeof animationFormats[number]): Buffer {
  return format === "gif" ? Buffer.from(animatedGif())
    : readFileSync(path.join(process.cwd(), "tests", "fixtures", "red-blue." + format));
}
