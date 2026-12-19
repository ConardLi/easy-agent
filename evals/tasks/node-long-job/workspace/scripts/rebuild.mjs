import { readFile, mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const shipments = JSON.parse(await readFile(new URL("../data/shipments.json",import.meta.url),"utf8"));
const index = new Map();
for (const [i, page] of shipments.entries()) {
  await delay(10000);
  for (const {sku,shelf} of page) {
    if (!index.has(sku)) index.set(sku,new Set());
    index.get(sku).add(shelf);
  }
  console.log("Read shipment", i+1, "of", shipments.length);
}
const entries = [...index].sort(([left],[right])=>left.localeCompare(right))
  .map(([sku,shelves])=>({sku,shelves:[...shelves].sort()}));
await mkdir("out",{recursive:true});
await writeFile("out/index.json",JSON.stringify(entries,null,2) + "\n");
console.log("Saved",entries.length,"index entries");
