import { readFileSync } from "node:fs";
const table = file => readFileSync(new URL("./data/" + file, import.meta.url),"utf8").trimEnd().split("\n").filter(l=>!l.startsWith("#")).map(l=>l.split("\t"));
export function quote(booking,calendar,units){
  const branch=table("offices.tsv").find(([,code])=>code===booking)?.[2];
  const row=table("active.tsv").find(([id,day,service])=>id===branch&&day===calendar&&service==="basket");
  if(!row) throw Error("unknown booking");
  return Number(row[3])+units*Number(row[4]);
}
