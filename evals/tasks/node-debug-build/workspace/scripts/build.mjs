import { mkdir, readFile, writeFile } from "node:fs/promises";
const pages = JSON.parse(await readFile("content/pages.json","utf8"));
const index = pages.map(page => ({ slug: page.slug, title: page.title.trim() }));
await mkdir("out", { recursive: true });
await writeFile("out/pages.json",JSON.stringify(index, null, 2) + "\n");
