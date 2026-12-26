import {makePool} from "./pool.mjs";
const pool = makePool(async key => key.toUpperCase());
console.log(await pool.get("tea"));
pool.invalidate("tea");
