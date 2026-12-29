if (process.argv.length !== 3 || process.argv[2] !== 'search') {
  console.error('Usage: node seismic.mjs search');
  process.exit(2);
}

const source = 'https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&starttime=2011-03-11&endtime=2011-03-12&minmagnitude=7&orderby=magnitude';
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
  const catalog = await read(source);
  if (catalog.type !== 'FeatureCollection' || !catalog.features.length) throw Error('Empty USGS catalogue');
  const records = catalog.features.map(({ id, properties: p }) => {
    if (!/^[a-z0-9_]+$/i.test(id) || p.url !== 'https://earthquake.usgs.gov/earthquakes/eventpage/' + id ||
        !Number.isFinite(p.mag) || !Number.isSafeInteger(p.time)) throw Error('Unexpected USGS record');
    return { id, magnitude: p.mag, time: new Date(p.time).toISOString(), url: p.url };
  });
  console.log(JSON.stringify({ source, records }, null, 2));
} catch (error) {
  console.error('USGS lookup failed:', error.cause?.code ?? error.message);
  process.exitCode = 1;
}
