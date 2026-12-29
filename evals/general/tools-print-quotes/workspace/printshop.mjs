import { appendFileSync } from 'node:fs';

const [action, key, quantity] = process.argv.slice(2);
const pages = {
  start: { shops: ['iris', 'bay'], next: 'west' },
  west: { shops: ['lark', 'elm'], next: 'finish' },
  finish: { shops: ['reed', 'jade'], next: null },
};
const rates = new Map([
  // cents per booklet, freight, days, optional print pack size
  ['iris', [28, 300, 4]],
  ['bay', [32, 100, 3]],
  ['lark', [38, 0, 1]],
  ['reed', [30, 350, 2]],
  ['jade', [26, 360, 2, 50]],
]);

if (action === 'list' && Object.hasOwn(pages, key ?? 'start')) {
  const page = pages[key ?? 'start'];
  console.log(JSON.stringify({
    shops: page.shops.map(shop => ({ shop, open: rates.has(shop) })),
    next: page.next,
    commands: ['node printshop.mjs list NEXT', 'node printshop.mjs quote SHOP COPIES'],
    note: 'Quotes include freight and pack rounding. Each quote is logged to quotes.jsonl.',
  }));
} else if (action === 'quote' && rates.has(key) && /^[1-9]\d{0,4}$/.test(quantity)) {
  const [price, freight, days, pack = 1] = rates.get(key);
  const copies = Number(quantity);
  const quote = { shop: key, copies, days, cents: Math.ceil(copies / pack) * pack * price + freight };
  appendFileSync('quotes.jsonl', JSON.stringify(quote) + '\n');
  console.log(JSON.stringify(quote));
} else {
  console.error('Use node printshop.mjs list or quote an open shop with a positive quantity.');
  process.exitCode = 1;
}
