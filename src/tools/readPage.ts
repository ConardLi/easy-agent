import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { ReadLimits } from "./fileReadTool.js";
import { decodeText } from "./textFormat.js";

/** Show notebook sources, without embedding outputs, attachments or execution metadata. */
export function notebookText(bytes: Buffer): string {
  const notebook = JSON.parse(decodeText(bytes, { strict: true }).text);
  if (!Array.isArray(notebook?.cells)) throw new Error("Invalid notebook: expected a cells array.");
  return notebook.cells
    .map((cell: unknown, index: number) => {
      const { cell_type, source } = (cell ?? {}) as { cell_type?: unknown; source?: unknown };
      const text = Array.isArray(source) && source.every((line) => typeof line === "string") ? source.join("") : source;
      if (typeof cell_type !== "string" || typeof text !== "string")
        throw new Error(`Invalid notebook cell ${index + 1}.`);
      return `Cell ${index + 1} (${cell_type})\n${text}`;
    })
    .join("\n\n");
}

const BINARY_ERROR = "Cannot read binary data as text. Use a tool for this file format.";

/** Decode across chunk boundaries. A BOM selects UTF-16, otherwise the default is UTF-8. */
async function* readText(handle: FileHandle, rejectBinary: boolean, signal?: AbortSignal) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let decoder: TextDecoder | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer);
    const bytes = buffer.subarray(0, bytesRead);
    if (!decoder) {
      const bom = bytes.length >= 2 ? bytes.readUInt16BE() : 0;
      decoder = new TextDecoder(bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8", {
        fatal: rejectBinary,
      });
    }
    let text: string;
    try {
      text = decoder.decode(bytes, { stream: bytesRead > 0 });
    } catch {
      throw new Error(BINARY_ERROR);
    }
    if (rejectBinary && text.includes("\0")) throw new Error(BINARY_ERROR);
    yield { bytes, text };
    if (!bytesRead) return;
  }
}

interface PageRequest {
  start: number;
  count: number;
  limits: ReadLimits;
  rejectBinary: boolean;
  notebook: boolean;
  digest: boolean;
  signal?: AbortSignal;
}

/** Scan once for the total line count and edit guard. Keep only bounded prefixes of requested lines. */
export async function readPage(handle: FileHandle, request: PageRequest) {
  const { start, count, limits } = request;
  const hash = request.digest ? createHash("sha256") : undefined;
  const rows: string[] = [];
  let line = 1;
  let chars = 0;
  let cut = 0;
  let width = 0;
  let prefix = "";
  let lastCR = false;

  const collect = (text: string) => {
    let cursor = 0;
    while (cursor < text.length) {
      const newline = text.indexOf("\n", cursor);
      const end = newline < 0 ? text.length : newline;
      if (line >= start && rows.length < count && chars < limits.maxChars) {
        if (end > cursor) {
          width += end - cursor;
          lastCR = text[end - 1] === "\r";
          prefix += text.slice(cursor, Math.min(end, cursor + limits.maxLineChars - prefix.length));
        }
        if (newline >= 0) {
          if (lastCR) width--;
          const clipped = width > limits.maxLineChars;
          const row = clipped ? `${prefix} [… ${width - limits.maxLineChars} more characters]` : prefix.slice(0, width);
          const size = chars + row.length + 2;
          // As the line number grows, earlier rows need the same padding.
          if (rows.length && size + (rows.length + 1) * String(line).length > limits.maxChars - 400) {
            chars = limits.maxChars;
          } else {
            if (clipped) cut++;
            rows.push(row);
            chars = size;
          }
          width = 0;
          prefix = "";
          lastCR = false;
        }
      }
      if (newline < 0) break;
      line++;
      cursor = end + 1;
    }
  };

  if (request.notebook) {
    const bytes = await handle.readFile({ signal: request.signal });
    hash?.update(bytes);
    collect(notebookText(bytes));
  } else {
    for await (const { bytes, text } of readText(handle, request.rejectBinary, request.signal)) {
      hash?.update(bytes);
      collect(text);
    }
  }
  // Preserve the final empty line of a file ending in a newline.
  collect("\n");
  const total = line - 1;
  const end = start + rows.length - 1;
  const pad = String(end).length;
  const numbered = rows.map((row, index) => `${String(index + start).padStart(pad, " ")}\t${row}`).join("\n");
  return { numbered, cut, total, end, digest: hash?.digest("hex") };
}
