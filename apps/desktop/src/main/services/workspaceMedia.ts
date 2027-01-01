import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { mediaDestination, type WorkspaceMedia } from "../../shared/workspaceMedia";

function inside(root: string, file: string) {
  const path = relative(root, file);
  return path && !isAbsolute(path) && !path.split(sep).some((part) => part.startsWith("."));
}

async function directPath(root: string, path: string) {
  const canonical = await realpath(path);
  if (canonical === path) return true;
  // Windows may have canonicalized only letter case. Check each component
  // on that fallback path so that junctions cannot masquerade as renames.
  if (process.platform !== "win32" || relative(path, canonical) !== "") return false;
  let part = root;
  for (const segment of relative(root, path).split(sep)) {
    part = resolve(part, segment);
    if ((await lstat(part)).isSymbolicLink()) return false;
  }
  return true;
}

function matchesType(bytes: Uint8Array, mimeType: string): boolean {
  const prefix = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1024));
  switch (mimeType) {
    case "image/png":
      return prefix.toString("hex", 0, 8) === "89504e470d0a1a0a";
    case "image/jpeg":
      return prefix.toString("hex", 0, 3) === "ffd8ff";
    case "image/gif":
      return /^GIF8[79]a$/.test(prefix.toString("latin1", 0, 6));
    case "image/webp":
      return prefix.toString("latin1", 0, 4) === "RIFF" && prefix.toString("latin1", 8, 12) === "WEBP";
    case "image/svg+xml":
      return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/.test(prefix.toString("utf8"));
    case "video/mp4":
      return prefix.toString("latin1", 4, 8) === "ftyp";
    case "video/webm":
      return prefix.toString("hex", 0, 4) === "1a45dfa3";
    default:
      return false;
  }
}

/** WorkspaceStore records the canonical folder the user opened. Never use
 * shell.openPath, follow links, or expose a general readFile through IPC. */
export async function readWorkspaceMedia(root: string, url: string): Promise<WorkspaceMedia | null> {
  const media = mediaDestination(url);
  if (!media) return null;
  const requested = resolve(root, media.path);
  if (!inside(root, requested)) return null;
  // Keep the workspace's own canonical drive and directory spelling.
  const path = resolve(root, relative(root, requested));
  const limit = (media.video ? 16 : media.mimeType === "image/svg+xml" ? 2 : 8) * 1024 * 1024;
  try {
    if (!(await directPath(root, path))) return null;
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size === 0 || before.size > limit) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = await handle.stat();
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        file.ino !== before.ino ||
        file.dev !== before.dev ||
        file.size !== before.size ||
        !(await directPath(root, path))
      )
        return null;
      const bytes = new Uint8Array(file.size);
      const { bytesRead } = await handle.read(bytes, 0, file.size, 0);
      if (bytesRead !== file.size || !matchesType(bytes, media.mimeType)) return null;
      return { bytes: bytes.buffer, mimeType: media.mimeType };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
