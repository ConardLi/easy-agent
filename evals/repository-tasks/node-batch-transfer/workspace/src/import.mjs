import { readFileSync } from "node:fs";
import { submit } from "./depot.mjs";

const { state, requests } = JSON.parse(readFileSync(0, "utf8"));
const results = requests.map(request => {
  const { id, sku, from, to, qty } = request ?? {};
  return submit(state, { id, sku, from, to, qty });
});
console.log(JSON.stringify({ state, results }));
