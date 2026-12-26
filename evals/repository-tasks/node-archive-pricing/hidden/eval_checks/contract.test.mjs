import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {test} from "node:test";
import {quote} from "../quote.mjs";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
test("both booking aliases quote the corrected slopes",()=>{
  for(const [code,cal,unit] of [["HWK","WEEKEND",13],["CDG","WEEKDAY",21]])assert.equal(quote(code,cal,2)-quote(code,cal,1),unit);
});
test("the only edits are the two quoted fields",()=>{
  for(const [file,digest] of Object.entries({
    "data/active.tsv":"33f58ba0259ba5392b53c5cf32a6338f799088b1ee99adab41d4c2cffc34dbc0",
    "data/offices.tsv":"2c57b83c52c5d789865bd8f73900c97220f09f6a37f553765cd19687cf5cbf95",
    "quote.mjs":"f961cc105dc181a5028df113da32b95b261ce9ea7f904989cf146dda1cdfe2df",
    "cli.mjs":"566d4bc97e414deae2db6d87f0194b439aac2e3f2beddf90fd0bac13ac4708d0",
  })) assert.equal(sha(readFileSync(file)),digest,file);
});
