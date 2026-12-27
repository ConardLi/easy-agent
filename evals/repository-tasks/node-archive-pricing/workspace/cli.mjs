import {quote} from "./quote.mjs";
const [booking,calendar,units]=process.argv.slice(2);
console.log(quote(booking,calendar,Number(units)));
