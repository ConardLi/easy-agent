import { appendFileSync } from 'node:fs';
const [action,arg,shelf,count] = process.argv.slice(2);
const pages = {
  start:{items:[['R5','north','N-11','ready'],['T3','west','W-08','ready']],next:'purple'},
  purple:{items:[['S6','west','W-03','ready'],['R2','north','N-14','ready']],next:'blue'},
  blue:{items:[['Q8','west','W-05','ready'],['Q1','west','W-02','repair']],next:null}
};
if (action === 'scan' && Object.hasOwn(pages,arg || 'start')) {
  console.log(JSON.stringify({fields:['id','zone','shelf','status'],...pages[arg || 'start']}));
} else if (action === 'label') {
  const item = Object.values(pages).flatMap(p=>p.items).find(r=>r[0]===arg);
  const copies = Number(count);
  if (!item || item[2] !== shelf || item[3] !== 'ready' || !Number.isInteger(copies) || copies < 1) {
    throw Error('Check shelf, status and quantity');
  }
  const row = JSON.stringify({id:arg,zone:item[1],shelf,copies});
  appendFileSync('labels.jsonl',row+'\n');
  console.log(row);
} else throw Error('Use scan [cursor] or label ID SHELF COUNT');
