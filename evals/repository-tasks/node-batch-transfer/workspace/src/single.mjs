export function post(state, record) {
  const { id, sku, from, to, qty } = record ?? {};
  if (![id, sku, from, to].every(x => typeof x === "string" && x.length) ||
      from === to || !Number.isSafeInteger(qty) || qty <= 0) {
    return { ok: false, code: "INVALID" };
  }
  if (state.journal.some(entry => entry.id === id)) return { ok: false, code: "DUPLICATE" };
  const locate = site => state.bins.find(bin => bin.site === site && bin.sku === sku);
  const source = locate(from);
  const target = locate(to);
  if (!source || !target) return { ok: false, code: "UNKNOWN" };
  if (source.qty - qty < source.reserved) return { ok: false, code: "SHORT" };
  source.qty -= qty;
  target.qty += qty;
  state.journal.push({ id, sku, from, to, qty });
  return { ok: true, id };
}
