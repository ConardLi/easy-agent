const users = new Map([
  ["a", { id: "a", name: "Ari", deleted: false }],
  ["b", { id: "b", name: "Bea", deleted: true }],
]);

export function getUser(id, includeDeleted = false) {
  const user = users.get(id);
  return user && (!user.deleted || includeDeleted) ? user : null;
}
