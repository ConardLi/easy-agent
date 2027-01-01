/** A Markdown destination, never an authorization to read it. The main
 * process also checks the active workspace, file identity, size and bytes. */
export function mediaDestination(url: string) {
  if (!url || url.length > 4096) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.split(/[?#]/, 1)[0]!).replaceAll("\\", "/");
  } catch {
    return null;
  }
  if (/^file:\/\/\//i.test(path)) path = path.slice(7).replace(/^\/([a-z]:\/)/i, "$1");
  if (/^\/\/|[\p{Cc}]/u.test(path) || path.replace(/^[a-z]:\//i, "").includes(":")) return null;
  if (path.split("/").some((part) => part.startsWith(".") && part !== ".")) return null;
  const extension = /\.(png|jpe?g|gif|webp|svg|mp4|webm)$/i.exec(path)?.[1]?.toLowerCase();
  if (!extension) return null;
  const video = extension === "mp4" || extension === "webm";
  const format = extension === "jpg" ? "jpeg" : extension === "svg" ? "svg+xml" : extension;
  return { path, video, mimeType: (video ? "video/" : "image/") + format };
}

export interface WorkspaceMedia {
  bytes: ArrayBuffer;
  mimeType: string;
}
