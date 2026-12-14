import type { ElectronApplication } from "@playwright/test";

/**
 * Test-only control of `session/trace` at the IPC boundary: hold the answer
 * for one session, or fail the next reads. The read still goes to the real
 * Agent; other calls are untouched. `restoreTrace` puts the handler back.
 */
export async function controlTrace(app: ElectronApplication, options: { sessionId?: string; delay?: number; failures?: number }) {
  await app.evaluate(({ ipcMain }, data) => {
    type Handler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown;
    const state = globalThis as typeof globalThis & { traceOriginal?: Handler; traceCompleted?: number; traceFailures?: number };
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
    state.traceOriginal ??= handlers.get("agent:call");
    const original = state.traceOriginal;
    if (!original) throw new Error("Agent IPC handler missing");
    state.traceCompleted = 0;
    state.traceFailures = data.failures ?? 0;
    ipcMain.removeHandler("agent:call");
    ipcMain.handle("agent:call", async (event, workspace, method, params) => {
      const sessionId = (params as { sessionId?: string } | undefined)?.sessionId;
      if (method !== "session/trace" || (data.sessionId && sessionId !== data.sessionId)) return original(event, workspace, method, params);
      if (data.delay) await new Promise((resolve) => setTimeout(resolve, data.delay));
      try {
        if ((state.traceFailures ?? 0) > 0) {
          state.traceFailures = (state.traceFailures ?? 0) - 1;
          return { ok: false, error: { code: -32000, message: "记录读取失败（测试）" } };
        }
        return await original(event, workspace, method, params);
      } finally {
        state.traceCompleted = (state.traceCompleted ?? 0) + 1;
      }
    });
  }, options);
}

export async function restoreTrace(app: ElectronApplication) {
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown;
    const state = globalThis as typeof globalThis & { traceOriginal?: Handler };
    if (!state.traceOriginal) return;
    ipcMain.removeHandler("agent:call");
    ipcMain.handle("agent:call", state.traceOriginal);
  });
}

export async function completedTraceReads(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as typeof globalThis & { traceCompleted?: number }).traceCompleted ?? 0);
}
