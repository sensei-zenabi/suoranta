const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const { decodeSurface } = require('../map.js');
const day = '2026-12-19';
function grid(layer, patch = {}, length, n = 0) {
  const header = { version: 1, layer, day, cycles: [0, 6, 12, 18],
    retrieved: '2026-12-20T01:00:00Z', ...patch };
  const body = Buffer.alloc(length ?? 1440 * 721 * (layer === 'ice' ? 1 : 2));
  body.writeUInt16LE(n);
  return new Blob([gzipSync(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), body]))]);
}
test('solar retains integer flux above 255 and ice retains the missing code', async () => {
  assert.equal((await decodeSurface(grid('solar', {}, undefined, 467), 'solar', day))[0], 467);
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
  await assert.rejects(decodeSurface(grid('solar', {}, undefined, 950), 'solar', day));
  await assert.rejects(decodeSurface(new Blob(['bad gzip']), 'solar', day));
});
