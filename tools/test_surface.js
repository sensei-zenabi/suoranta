const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const { decodeSurface } = require('../map.js');
const day = '2026-12-19';
function grid(layer, patch = {}, length, n = 0) {
  const header = { version: layer === 'solar' ? 2 : 1, layer, day, cycles: [0, 6, 12, 18],
    retrieved: '2026-12-20T01:00:00Z', ...patch };
  const body = Buffer.alloc(length ?? 1440 * 721 * (layer === 'ice' ? 1 : 2));
  body.writeUInt16LE(n);
  return new Blob([gzipSync(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), body]))]);
}
test('solar retains flux above 255 and ice retains the missing code', async () => {
  assert.equal((await decodeSurface(grid('solar', {}, undefined, 4670), 'solar', day))[0], 467);
  assert.equal((await decodeSurface(grid('ice', {}, undefined, 255), 'ice', day))[0], 255);
});
test('rejects wrong UTC dates, premature retrieval, missing cycles and incorrect layer', async () => {
  for (const patch of [{ day: '2026-12-18' }, { retrieved: '2026-12-19T23:59:59Z' },
    { cycles: [0, 6, 18] }, { layer: 'ice' }]) {
    await assert.rejects(decodeSurface(grid('solar', patch), 'solar', day));
  }
});
test('rejects truncated or out-of-range rasters', async () => {
  await assert.rejects(decodeSurface(grid('ice', {}, 20), 'ice', day));
  await assert.rejects(decodeSurface(grid('ice', {}, undefined, 101), 'ice', day));
  await assert.rejects(decodeSurface(grid('solar', {}, undefined, 9500), 'solar', day));
  await assert.rejects(decodeSurface(new Blob(['bad gzip']), 'solar', day));
});

test('solar retains tenths near zero and rejects old whole-watt grids', async () => {
  for (const n of [0, 4, 10, 2836]) {
    const values = await decodeSurface(grid('solar', {}, undefined, n), 'solar', day);
    assert.equal(values[0].toFixed(1), (n / 10).toFixed(1));
  }
  await assert.rejects(decodeSurface(grid('solar', { version: 1 }), 'solar', day));
});

test('land snow retains millimetres, including deep snow, and distinguishes missing from zero', async () => {
  for (const n of [0, 9, 10, 327, 1024, 65535]) {
    const values = await decodeSurface(grid('snow', {}, undefined, n), 'snow', day);
    assert.equal(values[0], n);
  }
  await assert.rejects(decodeSurface(grid('snow', {}, undefined, 65534), 'snow', day));
  await assert.rejects(decodeSurface(grid('snow', { cycles: [0, 6, 12] }), 'snow', day));
  await assert.rejects(decodeSurface(grid('ice'), 'snow', day));
  await assert.rejects(decodeSurface(grid('snow'), 'snow', '2026-12-20'));
});

test('snow anomaly uses complete matching normals and signed centimetres', async () => {
  const { snowDifference } = require('../map.js');
  const layer = 'snow-normal';
  const meta = { baseline: '1991-2020', source: 'ERA5', samples: 120 };
  const data = await decodeSurface(grid(layer, meta, undefined, 132), layer, day);
  assert.equal(snowDifference(150, data[0]), '+1.8 cm');
  assert.equal(snowDifference(0, data[0]), '-13.2 cm');
  assert.equal(snowDifference(0, 0), '0.0 cm');
  // Greenland, 73.75 N 40 W, plus rounding variants of the glacier value.
  for (const normal of [33333, 33334, 33330]) {
    assert.equal(snowDifference(1282, normal), 'N/A');
  }
  assert.equal(snowDifference(65535, 33334), '—');
  assert.equal(snowDifference(1282, 1300), '-1.8 cm');
  for (const n of [undefined, 65535]) {
    assert.equal(snowDifference(n, 0), '—');
    assert.equal(snowDifference(0, n), '—');
  }
  for (const patch of [{ samples: 119 }, { baseline: '1981-2010' }, { day: '2026-12-18' }]) {
    await assert.rejects(decodeSurface(grid(layer, { ...meta, ...patch }), layer, day));
  }
});

test('exclude mixed ice and tagged samples while keeping ordinary deep snow', async () => {
  const { snowDifference } = require('../map.js');
  const meta = { baseline: '1991-2020', source: 'ERA5', samples: 120 };
  for (const n of [33123, 33212, 65534]) assert.equal(snowDifference(188, n), 'N/A');
  assert.equal(snowDifference(12000, 5000), '+700.0 cm');
  const blob = grid('snow-normal', { ...meta, iceScreen: 1 }, undefined, 65534);
  assert.equal((await decodeSurface(blob, 'snow-normal', day))[0], 65534);
  await assert.rejects(decodeSurface(grid('snow-normal', meta, undefined, 65534), 'snow-normal', day));
});
