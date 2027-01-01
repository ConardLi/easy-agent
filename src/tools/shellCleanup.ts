/**
 * Catch an accidental recursive cleanup of the shell's current/previous
 * directory. A failed temporary-directory change followed by another cd
 * can leave OLDPWD pointing at the project. Check the whole script before
 * any part of it starts. This targeted check is not a shell sandbox.
 */
export const UNSAFE_DIRECTORY_CLEANUP =
  "Command not executed. Recursive cleanup of PWD or OLDPWD can remove the workspace if a directory change fails. " +
  "Stop if temporary directory creation fails. Use a verified, dedicated temporary path and clean up only that path.";

function removesShellDirectory(words: readonly string[]): boolean {
  let i = 0;
  while (
    i < words.length &&
    (/^[A-Za-z_]\w*=/.test(words[i]!) || /^(?:command|exec|env|sudo|then|do|else|!)$/.test(words[i]!))
  )
    i++;
  if (!/^(?:.*\/)?rm$/.test(words[i] ?? "")) return false;
  let options = true;
  let recursive = false;
  let directory = false;
  for (const word of words.slice(i + 1)) {
    if (options && word === "--") options = false;
    else if (options && word.startsWith("-")) {
      if (word === "--recursive" || /^-[a-zA-Z]*[rR]/.test(word)) recursive = true;
    } else if (/^\$(?:(?:OLD)?PWD|\{(?:OLD)?PWD\})(?:\/[./]*\*?)?$/.test(word)) directory = true;
  }
  return recursive && directory;
}

/** Keep command boundaries and distinguish expandable words from literals. */
export function unsafeDirectoryCleanup(command: string): boolean {
  if (!command.includes("rm") || !command.includes("PWD")) return false;
  let quote = "";
  let word = "";
  let words: string[] = [];
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\" && quote !== "'") {
      const next = command[++i];
      if (next && next !== "\n") word += next === "$" ? "\\$" : next;
    } else if (quote && c === quote) {
      quote = "";
    } else if (!quote && (c === "'" || c === '"')) {
      quote = c;
    } else if (!quote && c === "#" && !word) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
    } else if (!quote && /[ \t\r\n;|&()]/.test(c)) {
      if (word) words.push(word);
      word = "";
      if (!/[ \t\r]/.test(c)) {
        if (removesShellDirectory(words)) return true;
        words = [];
      }
    } else {
      word += quote === "'" && c === "$" ? "\\$" : c;
    }
  }
  if (word) words.push(word);
  return removesShellDirectory(words);
}
