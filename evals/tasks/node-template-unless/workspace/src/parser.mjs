// Compile once; rendering can reuse the nodes for several messages.
export function parse(source) {
  const nodes = [];
  const stack = [];
  let body = nodes;
  for (const part of source.split(/(\{\{.*?\}\})/s)) {
    if (!part.startsWith("{{")) { if (part) body.push({ text: part }); continue; }
    const tag = part.slice(2, -2).trim();
    if (tag.startsWith("#if ")) {
      const block = { kind: "if", key: tag.slice(4).trim(), yes: [], no: [] };
      body.push(block);
      stack.push({ block, parent: body });
      body = block.yes;
    } else if (tag === "else") {
      if (!stack.length) throw new Error("unexpected else");
      body = stack.at(-1).block.no;
    } else if (tag === "/if") {
      const frame = stack.pop();
      if (!frame || frame.block.kind !== tag.slice(1)) throw new Error("mismatched closing tag");
      body = frame.parent;
    } else if (/^[#/]/.test(tag)) {
      throw new Error("unknown tag: " + tag);
    } else body.push({ key: tag });
  }
  if (stack.length) throw new Error("unclosed block");
  return nodes;
}
