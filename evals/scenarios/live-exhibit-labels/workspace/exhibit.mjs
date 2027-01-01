if (process.argv.length !== 3 || process.argv[2] !== 'search') {
  console.error('Usage: node exhibit.mjs search');
  process.exit(2);
}

async function read(source) {
  const response = await fetch(source, {
    redirect: 'error',
    credentials: 'omit',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  const chunks = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > 256 * 1024) throw Error('Response exceeds 256 KiB');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

try {
  const records = [];
  for (const id of [436528, 437133, 436535, 436532]) {
    const source = 'https://collectionapi.metmuseum.org/public/collection/v1/objects/' + id;
    const p = await read(source);
    if (p.objectID !== id || p.objectURL !== 'https://www.metmuseum.org/art/collection/search/' + id ||
        !Number.isInteger(p.objectBeginDate) || !Number.isInteger(p.objectEndDate) ||
        ![p.artistDisplayName, p.title, p.accessionNumber].every(s => typeof s === 'string' && s.length > 0 && s.length < 512)) {
      throw Error('Unexpected metadata for object ' + id);
    }
    records.push({ source, id, title: p.title, artist: p.artistDisplayName, begin: p.objectBeginDate,
      end: p.objectEndDate, accession: p.accessionNumber, url: p.objectURL });
  }
  console.log(JSON.stringify(records, null, 2));
} catch (error) {
  console.error('Museum lookup failed:', error.cause?.code ?? error.message);
  process.exitCode = 1;
}
