/**
 * How a text file is stored on disk: its encoding, byte-order mark, and line
 * breaks. The file tools decode a file to a string with `decodeText`, work on
 * the string, and write it back with `encodeText` in the same format, so the
 * bytes they did not mean to change stay as they were.
 */

export type TextEncoding = "utf8" | "utf16le" | "utf16be";

export interface TextFormat {
  encoding: TextEncoding;
  /** The file starts with a byte-order mark. */
  bom: boolean;
  /** The line break most lines use. */
  eol: "\n" | "\r\n";
}

export interface DecodedText {
  /** The content without the byte-order mark. */
  text: string;
  format: TextFormat;
}

/** Thrown when a file cannot be decoded and encoded again without changing its bytes. */
export class UndecodableTextError extends Error {}

function swapBytes(data: Uint8Array): Buffer {
  const swapped = Buffer.from(data);
  swapped.swap16();
  return swapped;
}

/** The line break most of `text`'s lines end with; LF when there are none. */
export function dominantEol(text: string): "\n" | "\r\n" {
  let crlf = 0;
  let lf = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    if (index > 0 && text[index - 1] === "\r") crlf += 1;
    else lf += 1;
  }
  return crlf > lf ? "\r\n" : "\n";
}

/**
 * Decode a file's bytes. A byte-order mark selects UTF-8, UTF-16LE, or
 * UTF-16BE; without one the bytes are UTF-8. With `strict`, bytes that would
 * not come back unchanged from `encodeText` (invalid UTF-8, an odd-length
 * UTF-16 file) throw `UndecodableTextError`.
 */
export function decodeText(data: Uint8Array, options: { strict?: boolean } = {}): DecodedText {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let encoding: TextEncoding = "utf8";
  let bom = false;
  let text: string;
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    bom = true;
    text = buffer.subarray(3).toString("utf8");
  } else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    encoding = "utf16le";
    bom = true;
    text = buffer.subarray(2).toString("utf16le");
  } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    encoding = "utf16be";
    bom = true;
    text = swapBytes(buffer.subarray(2, buffer.length - (buffer.length % 2))).toString("utf16le");
  } else {
    text = buffer.toString("utf8");
  }
  const format: TextFormat = { encoding, bom, eol: dominantEol(text) };
  if (options.strict && !encodeText(text, format).equals(buffer)) {
    throw new UndecodableTextError(
      encoding === "utf8"
        ? "the file is not valid UTF-8 text, so changing it here could change bytes you did not edit"
        : `the file is not valid ${encoding === "utf16le" ? "UTF-16LE" : "UTF-16BE"} text`,
    );
  }
  return { text, format };
}

/** Encode `text` in `format`, adding the byte-order mark the format has. */
export function encodeText(text: string, format: TextFormat): Buffer {
  if (format.encoding === "utf8") {
    const body = Buffer.from(text, "utf8");
    return format.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
  }
  const little = Buffer.from(text, "utf16le");
  const body = format.encoding === "utf16be" ? swapBytes(little) : little;
  if (!format.bom) return body;
  return Buffer.concat([Buffer.from(format.encoding === "utf16le" ? [0xff, 0xfe] : [0xfe, 0xff]), body]);
}

/** `text` with every line break, CRLF or LF, written as `eol`. */
export function withEol(text: string, eol: "\n" | "\r\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return eol === "\n" ? lf : lf.replace(/\n/g, "\r\n");
}
