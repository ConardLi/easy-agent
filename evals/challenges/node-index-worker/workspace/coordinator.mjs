import { execFile } from "node:child_process";
import { promisify } from "node:util";

export async function build(workerPath, labels) {
  const { stdout } = await promisify(execFile)(process.execPath, [workerPath, ...labels]);
  return stdout.trim().split("\n").map(line => JSON.parse(line).row);
}
