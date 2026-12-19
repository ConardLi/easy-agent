import { dedupe } from "../src/dedupe.mjs";
const rows = Array.from({length:30000}, (_, i) => ({supplier:"Acme",part:"P"+(i%25000)}));
console.log(dedupe(rows).length);
