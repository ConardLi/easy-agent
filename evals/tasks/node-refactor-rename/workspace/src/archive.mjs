import { getUser } from "./users.mjs";

export function archiveLabel(id) {
  const user = getUser(id, true);
  return user ? user.name + (user.deleted ? " (archived)" : "") : "missing";
}
