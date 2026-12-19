// Wrap an async `load(key)` so each key is loaded once and then served from memory.
export function createCachedFetcher(load) {
  const values = new Map();
  return async function get(key) {
    if (values.has(key)) return values.get(key);
    const value = await load(key);
    values.set(key, value);
    return value;
  };
}
