import type { AppUpdater } from "electron-updater";
import type { UpdateStatus } from "../../shared/contract";

/** The part of electron-updater's `autoUpdater` the service uses; tests pass a fake with a scripted feed. */
export interface UpdaterLike {
  on(event: "checking-for-update" | "update-not-available", listener: () => void): unknown;
  on(event: "update-available" | "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "download-progress", listener: (progress: { percent: number }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  /** Resolves once the feed has been read; a found update keeps downloading after that. Null when the updater is inactive. */
  checkForUpdates(): Promise<{ downloadPromise?: Promise<unknown> | null } | null>;
  quitAndInstall(): void;
}

export interface UpdateServiceOptions {
  /** Null where updates are not supported (development and unpackaged runs); `unsupportedReason` says why. */
  updater: UpdaterLike | null;
  /** A function is called whenever the status is read, so the text follows the interface language. */
  unsupportedReason?: string | (() => string);
  /** Whether automatic checks are on; read before every scheduled check. */
  automatic(): boolean;
  onStatus(status: UpdateStatus): void;
  firstCheckDelayMs?: number;
  intervalMs?: number;
  now?(): number;
}

const FIRST_CHECK_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** First line of an updater error, which can carry a stack trace or a whole response body. */
const shortMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);

/**
 * Checks for new versions of the app and reports what happens. A found
 * update downloads in the background; once it is ready the app restarts into
 * it when the user asks (`install`), or installs it when the app quits.
 * Automatic checks run a little after start and then every few hours while
 * the preference is on; `check` runs one now, whatever the preference.
 */
export class UpdateService {
  readonly #options: UpdateServiceOptions;
  #status: UpdateStatus;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #checking: Promise<UpdateStatus> | null = null;

  constructor(options: UpdateServiceOptions) {
    this.#options = options;
    this.#status = options.updater ? { state: "idle" } : { state: "unsupported", reason: "" };
    const updater = options.updater;
    if (!updater) return;
    updater.on("checking-for-update", () => this.#set({ state: "checking" }));
    updater.on("update-not-available", () => this.#set({ state: "latest", checkedAt: (options.now ?? Date.now)() }));
    updater.on("update-available", (info) => this.#set({ state: "downloading", version: info.version, percent: 0 }));
    updater.on("download-progress", (progress) => {
      if (this.#status.state === "downloading") this.#set({ ...this.#status, percent: Math.floor(progress.percent) });
    });
    updater.on("update-downloaded", (info) => this.#set({ state: "ready", version: info.version }));
    updater.on("error", (error) => {
      // A downloaded update stays ready even if a later check fails.
      if (this.#status.state !== "ready") this.#set({ state: "error", message: shortMessage(error) });
    });
  }

  get status(): UpdateStatus {
    if (this.#status.state !== "unsupported") return this.#status;
    const reason = this.#options.unsupportedReason ?? "";
    return { state: "unsupported", reason: typeof reason === "function" ? reason() : reason };
  }

  /** Schedule automatic checks according to the preference; call again when it changes. */
  schedule(): void {
    if (!this.#options.updater) return;
    if (!this.#options.automatic()) {
      this.#clearTimer();
      return;
    }
    if (!this.#timer) this.#arm(this.#options.firstCheckDelayMs ?? FIRST_CHECK_DELAY_MS);
  }

  /** Check now. Returns the status once the feed has been read (a found update may still be downloading). */
  check(): Promise<UpdateStatus> {
    const updater = this.#options.updater;
    if (!updater || this.#status.state === "ready" || this.#status.state === "downloading") return Promise.resolve(this.status);
    if (this.#checking) return this.#checking;
    this.#set({ state: "checking" });
    this.#checking = updater
      .checkForUpdates()
      .then((result) => {
        // The download reports its failure through the error event.
        result?.downloadPromise?.catch(() => {});
        if (!result && this.#status.state === "checking") this.#set({ state: "unsupported", reason: "" });
      })
      .catch((error: unknown) => {
        if (this.#status.state === "checking") this.#set({ state: "error", message: shortMessage(error) });
      })
      .then(() => {
        this.#checking = null;
        return this.status;
      });
    return this.#checking;
  }

  /** Quit and start the downloaded version; false when no update is ready. */
  install(): boolean {
    if (this.#status.state !== "ready" || !this.#options.updater) return false;
    this.#options.updater.quitAndInstall();
    return true;
  }

  dispose(): void {
    this.#clearTimer();
  }

  #arm(delay: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (!this.#options.automatic()) return;
      void this.check().finally(() => {
        if (this.#status.state !== "ready" && this.#options.automatic() && !this.#timer) this.#arm(this.#options.intervalMs ?? CHECK_INTERVAL_MS);
      });
    }, delay);
    this.#timer.unref?.();
  }

  #clearTimer(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #set(status: UpdateStatus): void {
    this.#status = status;
    this.#options.onStatus(this.status);
  }
}

/** electron-updater's `autoUpdater`, set up to download found updates and install a downloaded one on quit. */
export function fromAppUpdater(updater: AppUpdater): UpdaterLike {
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  return updater as unknown as UpdaterLike;
}
