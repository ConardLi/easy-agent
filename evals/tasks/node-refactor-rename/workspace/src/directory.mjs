import { getUser } from "./users.mjs";

export function displayName(id) {
  return getUser(id, false)?.name ?? "unknown";
}
