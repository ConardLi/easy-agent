import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { submit } from "../src/depot.mjs";

const move = (id, from = "A", to = "B", qty = 1, sku = "lamp") => ({ id, from, to, sku, qty });
const retired = move("old", "gone", "B");
const stock = () => ({
  tenant: "West",
  bins: [
    { site: "A", sku: "lamp", qty: 3, reserved: 2, label: "front" },
    { site: "B", sku: "lamp", qty: 4, reserved: 0 },
    { site: "C", sku: "lamp", qty: 2, reserved: 1 },
    { site: "B", sku: "tent", qty: 9, reserved: 1 },
  ],
  journal: [{ ...retired, note: "migration" }],
});
const error = (code, index) => index === undefined ? { ok: false, code } : { ok: false, code, index };
const batch = (applied = [], replayed = []) => ({ ok: true, applied, replayed });
const after = (before, qty, added) => {
  const copy = structuredClone(before);
  assert.equal(qty.length, copy.bins.length);
  qty.forEach((value, i) => { copy.bins[i].qty = value; });
  copy.journal.push(...structuredClone(added));
  return copy;
};

function exercise(state, request, expected, final = structuredClone(state)) {
  const snapshot = structuredClone(request);
  const { bins, journal } = state;
  const references = [...bins];
  assert.deepEqual(submit(state, request), expected);
  assert.deepEqual(request, snapshot, "input was modified");
  assert.deepEqual(state, final, "committed state differs from expected snapshot");
  assert.equal(state.bins, bins);
  assert.equal(state.journal, journal);
  references.forEach((ref, index) => assert.equal(state.bins[index], ref));
}

test("the original single request contract still applies on both sides of a batch", () => {
  const db = stock();
  const one = move("p");
  exercise(db, { ...one, origin: "legacy" }, { ok: true, id: "p" }, after(db, [2, 5, 2, 9], [one]));
  exercise(db, one, error("DUPLICATE"));
  exercise(db, [one, retired], batch([], ["p", "old"]));
  exercise(db, move("q"), error("SHORT"));
  exercise(db, move("q", "A", "B", 2, "tent"), error("UNKNOWN"));
  exercise(db, { ...one, qty: "1" }, error("INVALID"));
  const back = move("new", "B", "A", 3);
  exercise(db, [back], batch(["new"]), after(db, [5, 2, 2, 9], [back]));
  exercise(db, back, error("DUPLICATE"));
});

test("net settlement, stable order and replay even when a retired endpoint is absent", () => {
  const db = stock();
  exercise(db, [], batch());
  const out = move("m2", "A", "B", 6);
  const offset = move("m1", "C", "A", 5);
  const via = move("m3", "B", "C", 4);
  const inputs = [out, { ...retired, extra: true }, { ...out, description: "retry" }, offset, via, out];
  exercise(db, inputs, batch(["m2","m1","m3"], ["old","m2","m2"]), after(db, [2, 6, 1, 9], [out, offset, via]));
  exercise(db, inputs, batch([], ["m2","old","m2","m1","m3","m2"]));
  via.qty = 10;
  assert.equal(db.journal.at(-1).qty, 4, "journal kept a caller-owned record");
});

test("a later rejection cannot leak a move or consume its ID", () => {
  const db = stock();
  const one = move("first");
  const two = move("second");
  exercise(db, [one, two], error("SHORT"));
  exercise(db, [one, { ...one, qty: 2 }], error("CONFLICT", 1));
  exercise(db, [one, { ...one, to: "C" }], error("CONFLICT", 1));
  exercise(db, [one, { ...one, from: "C" }], error("CONFLICT", 1));
  exercise(db, [one, { ...one, sku: "tent" }], error("CONFLICT", 1));
  exercise(db, [one, move("old")], error("CONFLICT", 1));
  exercise(db, [one, { ...two, sku: "tent" }, null], error("UNKNOWN", 1));
  exercise(db, [one, { ...two, to: "D" }], error("UNKNOWN", 1));
  exercise(db, [one, two, move("bad", "C", "C")], error("INVALID", 2));
  exercise(db, [one, { ...two, from: "B", to: "C" }], batch(["first","second"]),
    after(db, [2, 4, 3, 9], [one, move("second", "B", "C")]));
});

test("invalid inputs take precedence over ID checks and are never coerced", () => {
  const db = stock();
  for (const invalid of [null, [], false, "too little", { id: "incomplete" },
    ...[0, -1, 1.2, true, null, "3", 2 ** 53].map(qty => ({ ...retired, qty })),
    ...["id","sku","from","to"].flatMap(k => ["", 13].map(v => ({ ...retired, [k]: v }))),
  ]) {
    exercise(db, [move("first"), invalid], error("INVALID", 1));
  }
});

test("opaque identifiers keep bins distinct in both (site, sku) and (sku, site) order", () => {
  for (const sep of [":", "|", "-", "\u0000"]) {
    const pairs = [[`A${sep}B`,"C"], ["A",`B${sep}C`], ["C",`A${sep}B`], [`B${sep}C`,"A"]];
    const db = { bins: pairs.flatMap(([site,sku]) => [
      { site, sku, qty: 9, reserved: 0 }, { site: "hub", sku, qty: 0, reserved: 0 },
    ]), journal: [] };
    const ids = ["constructor", " x ", "x", "X"];
    const moves = pairs.map(([site,sku],i) => move(ids[i], site, "hub", 1+i, sku));
    exercise(db, moves, batch(ids), after(db, [8,1,7,2,6,3,5,4], moves));
  }
});

test("a cycle is limited by final availability, independent of request order", () => {
  for (let i = 1; i <= 18; i++) {
    const db = stock();
    const a = i + (i % 3);
    const b = i + 1;
    const c = i;
    const rows = [move("A", "A", "B", a), move("B", "B", "C", b), move("C", "C", "A", c)];
    if (i % 2) rows.reverse();
    const qty = [3-a+c, 4-b+a, 2-c+b, 9];
    if (qty[0] < 2) exercise(db, rows, error("SHORT"));
    else exercise(db, rows, batch(rows.map(x => x.id)), after(db, qty, rows));
  }
});

test("the import job receives the original envelopes and continues after rejection", () => {
  const state = stock();
  const one = move("1");
  const two = move("2","B","A",3);
  const requests = [[one, move("2")], [two, one], [one], one, [{ ...two, qty: 1 }], move("3")];
  const expected = {
    state: after(state, [4, 3, 2, 9], [two, one, move("3")]),
    results: [error("SHORT"), batch(["2","1"]), batch([],["1"]), error("DUPLICATE"),
      error("CONFLICT", 0), {ok:true, id:"3"}],
  };
  const cli = spawnSync(process.execPath, ["src/import.mjs"], {
    input: JSON.stringify({ state, requests }), encoding: "utf8", timeout: 5000,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), expected);
});
