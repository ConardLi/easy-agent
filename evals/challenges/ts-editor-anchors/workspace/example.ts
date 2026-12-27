import {applyBatch} from "./editor.ts";
console.log(applyBatch("abcd", [{from:1,to:3,text:"Q"}], [{pos:2,bias:"right"}]));
