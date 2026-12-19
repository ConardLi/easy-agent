import { type ChildProcess, spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../../shared/i18n";

/** The folder name `git clone` would pick for `url`: its last path segment without `.git`. */
export function repositoryName(url: string): string {
  const trimmed = url.trim().replace(/[\\/]+$/, "");
  const last = trimmed.split(/[\\/:]/).pop() ?? "";
  const name = [...last.replace(/\.git$/i, "")].filter((c) => c >= " " && !'<>:"|?*'.includes(c)).join("");
  return name === "." || name === ".." ? "" : name;
}

/** Reject what git would read as an option or what is not an address at all. */
export function checkCloneUrl(url: string): string | null {
  const value = url.trim();
  if (!value) return t("填写仓库地址");
  if (value.startsWith("-") || /\s/.test(value) || value.length > 2000) return t("这不像是 Git 仓库地址");
  if (!repositoryName(value)) return t("从地址里读不出仓库名");
  return null;
}

const isEmptyOrMissing = async (path: string) => {
  try {
    return (await readdir(path)).length === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

export interface CloneJob {
  /** Resolves with the new folder, or rejects with git's output. */
  done: Promise<string>;
  cancel(): void;
}

/**
 * Run `git clone --progress` into `parent/<name>`. Git writes progress to
 * stderr with carriage returns; each update is passed on as one line. Git
 * never asks for credentials here: a private address fails with its message
 * instead of hanging on a prompt nobody sees.
 */
export function cloneRepository(url: string, parent: string, onProgress: (line: string) => void): CloneJob {
  let child: ChildProcess | undefined;
  let cancelled = false;
  const done = (async () => {
    const problem = checkCloneUrl(url);
    if (problem) throw new Error(problem);
    const target = join(parent, repositoryName(url));
    if (!(await isEmptyOrMissing(target))) throw new Error(t("{path} 已经存在且不是空文件夹", { path: target }));
    if (cancelled) throw new Error(t("已取消克隆"));
    return new Promise<string>((resolve, reject) => {
      const output: string[] = [];
      child = spawn("git", ["clone", "--progress", "--", url.trim(), target], {
        cwd: parent,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" },
        windowsHide: true,
      });
      let pending = "";
      const take = (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        const parts = pending.split(/\r\n|\r|\n/);
        pending = parts.pop() ?? "";
        for (const part of parts) {
          const line = part.trim();
          if (!line) continue;
          output.push(line);
          if (output.length > 200) output.shift();
          onProgress(line);
        }
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      child.once("error", (error) =>
        reject(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? t("没有找到 git，先安装 Git 再克隆") : error.message)),
      );
      child.once("close", (code) => {
        if (pending.trim()) output.push(pending.trim());
        if (cancelled) return reject(new Error(t("已取消克隆")));
        if (code === 0) return resolve(target);
        // Progress lines repeat the same counter; the reason is at the end.
        const tail = output.filter((line) => !/^(Receiving|Resolving|Counting|Compressing|remote: (Counting|Compressing|Enumerating))/.test(line)).slice(-12);
        reject(new Error(tail.join("\n") || t("git clone 退出，代码 {code}", { code: String(code) })));
      });
    });
  })();
  return {
    done,
    cancel: () => {
      cancelled = true;
      child?.kill();
    },
  };
}
