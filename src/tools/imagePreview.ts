/** Read previews can be resized. Attachments supplied by the user remain byte-for-byte unchanged. */
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { GifReader } from "omggif";
import type { ToolResult } from "./Tool.js";
import { imageBufferAsBlock, imageMediaType, MAX_IMAGE_BYTES } from "./imageUtils.js";

const MAX_PIXELS = 16_000_000;
function checkSize(width: number, height: number) {
  if (!width || !height || Math.max(width, height) > 16384 || width * height > MAX_PIXELS)
    throw new Error("Preview dimensions exceed the decode budget");
}

function decode(data: Buffer, type: string | null) {
  if (type === "image/jpeg") {
    return jpeg.decode(data, { maxResolutionInMP: MAX_PIXELS / 1_000_000, maxMemoryUsageInMB: 256 });
  }
  if (type === "image/gif") {
    const reader = new GifReader(data);
    const { width, height } = reader;
    checkSize(width, height);
    const frame = reader.frameInfo(0);
    if (frame.width + frame.x > width || frame.height + frame.y > height) throw new Error("Invalid GIF frame bounds");
    const pixels = Buffer.alloc(width * height * 4);
    reader.decodeAndBlitFrameRGBA(0, pixels);
    return { data: pixels, width, height };
  }
  if (type === "image/png") {
    // pngjs bounds inflation by the row count only for non-interlaced images.
    // Validate the single header before handing it the compressed data.
    if (data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR" || data[28] !== 0)
      throw new Error("Unsupported PNG header");
    checkSize(data.readUInt32BE(16), data.readUInt32BE(20));
    for (let i = 33; i + 12 <= data.length; i += 12 + data.readUInt32BE(i)) {
      if (data.toString("ascii", i + 4, i + 8) === "IHDR") throw new Error("Multiple PNG headers");
    }
    return PNG.sync.read(data);
  }
  throw new Error("Unsupported preview format");
}

/** Sample the middle of each input region. A 900k RGBA image fits even when incompressible. */
export function previewImage(file: string, bytes: Buffer): ToolResult {
  let result = imageBufferAsBlock(file, bytes);
  let label = "Read image";
  if (!result.ok && bytes.byteLength > MAX_IMAGE_BYTES) {
    try {
      const type = imageMediaType(file);
      const source = decode(bytes, type);
      const ratio = Math.min(1, Math.sqrt(900_000 / (source.width * source.height)));
      const width = Math.max(1, Math.floor(source.width * ratio));
      const height = Math.max(1, Math.floor(source.height * ratio));
      const image = new PNG({ width, height });
      for (let y = 0; y < height; y++) {
        const row = Math.floor(((y + 0.5) * source.height) / height) * source.width;
        for (let x = 0; x < width; x++) {
          const offset = (row + Math.floor(((x + 0.5) * source.width) / width)) * 4;
          image.data.writeUInt32LE(source.data.readUInt32LE(offset), (y * width + x) * 4);
        }
      }
      result = imageBufferAsBlock("preview.png", PNG.sync.write(image));
      label = `Read ${width}×${height} preview${type === "image/gif" ? " of first frame" : ""} of`;
    } catch {
      // Invalid, unsupported or over-budget inputs keep the actionable original size error.
    }
  }
  if (!result.ok) return { content: `Error: ${result.error}`, isError: true };
  return {
    content: [{ type: "text", text: `${label} ${file} (${result.mediaType}, ${result.bytes} bytes)` }, result.block],
  };
}
