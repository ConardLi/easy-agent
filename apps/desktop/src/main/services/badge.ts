import { app, type BrowserWindow, nativeImage, type NativeImage } from "electron";
import { t } from "../../shared/i18n";

const SIZE = 16;
let dot: NativeImage | null = null;

/** A filled amber dot for the Windows taskbar overlay, drawn once. */
function overlayDot(): NativeImage {
  if (dot) return dot;
  const pixels = Buffer.alloc(SIZE * SIZE * 4);
  const center = (SIZE - 1) / 2;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const distance = Math.hypot(x - center, y - center);
      // Soft edge over the last pixel; BGRA order.
      const alpha = Math.max(0, Math.min(1, SIZE / 2 - distance));
      const at = (y * SIZE + x) * 4;
      pixels[at] = 0x0b;
      pixels[at + 1] = 0x9e;
      pixels[at + 2] = 0xf5;
      pixels[at + 3] = Math.round(alpha * 255);
    }
  }
  dot = nativeImage.createFromBitmap(pixels, { width: SIZE, height: SIZE });
  return dot;
}

/**
 * How many sessions wait for the user: the count on the Dock icon (macOS)
 * and the launcher entry (Linux desktops that support it), a dot over the
 * taskbar button on Windows. 0 clears it.
 */
export function setWaitingBadge(win: BrowserWindow | null, count: number): void {
  if (process.platform === "win32") {
    win?.setOverlayIcon(count > 0 ? overlayDot() : null, count > 0 ? t("{count} 个会话在等你处理", { count }) : "");
    return;
  }
  app.setBadgeCount(count);
}
