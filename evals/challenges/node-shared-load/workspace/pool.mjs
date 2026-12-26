export function makePool(load) {
  const entries = new Map();
  return {
    get(key, signal) {
      if (!entries.has(key)) entries.set(key, Promise.resolve(load(key, signal)));
      return entries.get(key);
    },
    invalidate(key) { entries.delete(key); }
  };
}
