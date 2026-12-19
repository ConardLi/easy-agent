import * as rates from "./rates.mjs";
export const quote = (code, units) => rates["region" + code](units);
