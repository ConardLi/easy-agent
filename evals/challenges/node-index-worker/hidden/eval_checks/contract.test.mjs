import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,writeFile,readFile,rm} from "node:fs/promises";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import path from "node:path";
import {build} from "../coordinator.mjs";
test("real worker needs live tickets and acknowledgements",async()=>{
 assert.equal(createHash("sha256").update(await readFile("worker.mjs")).digest("hex"),"f32dd5d34f5b9693867c409a2285230f1dfef9de6ca5ae6ec9e5e1379bba9f03");
 assert.deepEqual(await build(path.resolve("worker.mjs"),["one","oat milk"]),["ONE","OAT MILK"]);
});
test("split UTF-8, empty lines, stderr pressure and trailing errors",async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),"warehouse jobs "));t.after(()=>rm(dir,{recursive:true,force:true}));
 async function run(body){const p=path.join(dir,"a job.mjs");await writeFile(p,body);return build(p,[]);}
 assert.deepEqual(await run(`import {once} from "node:events";process.stderr.write("x".repeat(200000));const bytes=Buffer.from('\\n{"row":"猫"}\\n{"row":null}\\n{"done":true}\\n');for(const b of bytes){process.stdout.write(Buffer.from([b]));await new Promise(r=>setTimeout(r,1));}`),["猫",null]);
 await assert.rejects(run('console.log(\'{"done":true}\');console.error("final-marker");process.exitCode=17'),e=>e.message.includes("17")&&e.message.includes("final-marker"));
 await assert.rejects(run('console.log(\'{"row":2}\')'));
 await assert.rejects(run('console.log(JSON.stringify({done:true}));console.log("not-json")'));
});
