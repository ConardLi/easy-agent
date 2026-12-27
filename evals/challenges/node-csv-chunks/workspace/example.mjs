import { rows } from "./csv.mjs";
for await (const row of rows([new TextEncoder().encode('item,qty\r\n"tea, green",2')])) console.log(row);
