import { parse } from "./parser.mjs";

function expand(nodes, data) {
  return nodes.map(n => {
    if ("text" in n) return n.text;
    if (!n.kind) return String(data[n.key] ?? "");
    return expand(data[n.key] ? n.yes : n.no, data);
  }).join("");
}

export function render(source, data) {
  return expand(parse(source), data);
}
