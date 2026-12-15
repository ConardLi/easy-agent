import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";

/**
 * Opens a path without following a symbolic link at its last component.
 *
 * Where the platform has `O_NOFOLLOW`, the open itself refuses the link. Where it has none
 * (Windows), the path is checked with `lstat` before opening and compared with the opened file
 * afterwards, so a link swapped in between is refused before any data is read or written through it.
 * A refused link fails with `ELOOP` in both cases.
 */
export interface NoFollowOpener {
  open(filePath: string, flags: number, mode?: number): Promise<fs.FileHandle>;
  openSync(filePath: string, flags: number, mode?: number): number;
}

function symlinkRefused(filePath: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`ELOOP: symbolic link refused, open '${filePath}'`);
  error.code = "ELOOP";
  error.syscall = "open";
  error.path = filePath;
  return error;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function lstatIfPresent(filePath: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function lstatIfPresentSync(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** The path still names the file that was opened, and not through a link. */
function namesOpenedFile(atPath: Stats | undefined, opened: Stats): boolean {
  return atPath !== undefined && !atPath.isSymbolicLink() && atPath.dev === opened.dev && atPath.ino === opened.ino;
}

export function createNoFollowOpener(noFollow: number | undefined): NoFollowOpener {
  if (noFollow !== undefined) {
    return {
      open: (filePath, flags, mode) => fs.open(filePath, flags | noFollow, mode),
      openSync: (filePath, flags, mode) => openSync(filePath, flags | noFollow, mode),
    };
  }
  return {
    async open(filePath, flags, mode) {
      if ((await lstatIfPresent(filePath))?.isSymbolicLink()) throw symlinkRefused(filePath);
      const handle = await fs.open(filePath, flags, mode);
      try {
        if (!namesOpenedFile(await lstatIfPresent(filePath), await handle.stat())) throw symlinkRefused(filePath);
        return handle;
      } catch (error) {
        await handle.close().catch(() => {});
        throw error;
      }
    },
    openSync(filePath, flags, mode) {
      if (lstatIfPresentSync(filePath)?.isSymbolicLink()) throw symlinkRefused(filePath);
      const fd = openSync(filePath, flags, mode);
      try {
        if (!namesOpenedFile(lstatIfPresentSync(filePath), fstatSync(fd))) throw symlinkRefused(filePath);
        return fd;
      } catch (error) {
        try {
          closeSync(fd);
        } catch {
          // The refusal is the error worth reporting.
        }
        throw error;
      }
    },
  };
}

const platformOpener = createNoFollowOpener(constants.O_NOFOLLOW);

/** `fs.open` that refuses a symbolic link at the last path component on every platform. */
export const openNoFollow = platformOpener.open;
/** `fs.openSync` that refuses a symbolic link at the last path component on every platform. */
export const openNoFollowSync = platformOpener.openSync;
