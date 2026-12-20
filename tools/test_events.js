const test = require('node:test');
const assert = require('node:assert/strict');
const { observations } = require('../map.js');

const start = Date.parse('2026-12-18T00:00:00Z');
const end = start + 86400000;
function feature(type, coordinates, properties = {}) {
  return {
    type: 'Feature',
    properties: {
      id: 'EONET_1', title: 'Storm', categories: [{ id: 'severeStorms', title: 'Severe Storms' }],
      date: new Date(start).toISOString(), ...properties,
    },
    geometry: { type, coordinates },
  };
}
const parse = (...features) => observations({ type: 'FeatureCollection', features }, start, end);

test('filters and orders individual track positions in UTC, including start and excluding end', () => {
  const [track] = parse(feature('LineString', [[0, 0], [-179, 2], [179, 1], [1, 1]], {
    geometryDates: ['2026-12-17 23:59:59', '2026-12-18 12:00:00', '2026-12-18 00:00:00', '2026-12-19 00:00:00'],
  }));
  assert.deepEqual(track.map(item => item.point), [[179, 1], [-179, 2]]);
  assert.equal(track[0].time, start);
});

test('keeps polygon rings and groups separate point reports by event ID', () => {
  const rings = [[[0, 0], [1, 0], [1, 1], [0, 0]]];
  const groups = parse(feature('Polygon', rings), feature('Point', [3, 5], { id: 'B' }),
    feature('Point', [4, 6], { id: 'B', date: '2026-12-18T08:00:00Z', magnitudeValue: 0 }));
  assert.deepEqual(groups[0][0].rings, rings);
  assert.equal(groups[1].length, 2);
  assert.equal(groups[1][1].p.magnitudeValue, 0);
});

test('distinguishes a valid empty result from an invalid replacement', () => {
  assert.deepEqual(parse(), []);
  assert.deepEqual(parse(feature('Point', [0, 0], { date: new Date(end).toISOString() })), []);
  assert.throws(() => observations({}, start, end));
  assert.throws(() => parse(feature('Point', [0, 91])));
  assert.throws(() => parse(feature('Point', [0, 0], { date: 'bad' })));
});

test('bad features cannot discard valid observations or leave partial tracks', () => {
  const groups = parse(null, feature('LineString', [[0, 0], [3, 92]]), feature('Point', [3, 5]));
  assert.deepEqual(groups[0].map(item => item.point), [[3, 5]]);
});

test('publish filters by day, preserves good cache on failure and accepts a new empty day', async t => {
  const fs = require('node:fs');
  const { publish } = require('./update_events.js');
  const folder = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'eonet-'));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  let day = '2026-12-18';
  let features = [null, feature('Point', [1, 2]), feature('Point', [0, 0], { date: new Date(end).toISOString() })];
  t.mock.method(global, 'setTimeout', fn => fn());
  t.mock.method(global, 'fetch', async url => ({ ok: true, json: async () => url.includes('day.json')
    ? { day: '2026-12-17', layers: { latest: day } } : { type: 'FeatureCollection', features } }));
  const read = () => JSON.parse(fs.readFileSync(folder + '/events.json'));
  await publish(folder);
  const saved = read();
  assert.equal(saved.features.length, 1);
  assert.equal(saved.rejected, 1);
  features = [];
  await assert.rejects(publish(folder));
  assert.deepEqual(read(), saved);
  day = '2026-12-19';
  await publish(folder);
  assert.equal(read().count, 0);
});

test('overlapping observations remain selectable, filterable and hidden on ocean', async t => {
  const elements = new Map();
  function element() {
    return {
      style: {}, children: [], setAttribute() {}, showModal() {}, close() {},
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      querySelector: find, getContext: () => ({}),
    };
  }
  function find(key) {
    if (!elements.has(key)) elements.set(key, element());
    return elements.get(key);
  }
  global.document = { querySelector: find, createElement: element };
  t.after(() => { delete global.document; });
  const day = { valid: new Date(start).toISOString(), end: new Date(end).toISOString() };
  t.mock.method(Date, 'now', () => end + 100);
  t.mock.method(global, 'setInterval', () => 0);
  t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({
    day: day.valid.slice(0, 10), retrieved: day.end, count: 2, type: 'FeatureCollection',
    features: ['A', 'B'].map(id => feature('Point', [0, 0], { id, title: id, sources: [{}] })),
  }) }));
  const overlay = global.createNaturalEvents({ record() {}, scheduleDraw() {},
    projectLatitude: () => 90, worldWidth: 360, utc: String });
  overlay.update(false, day);
  find('#events-toggle').onclick();
  await new Promise(resolve => setImmediate(resolve));
  const ctx = new Proxy({}, { get: () => () => {} });
  overlay.draw(ctx, 0, 360, 0, 1);
  assert.ok(overlay.inspect({ x: 180, y: 90 }));
  assert.equal(find('div').children.length, 2);
  find('div').children[1].onclick();
  assert.equal(find('h2').textContent, 'B');
  const input = find('#events-categories').children[0].children[0];
  input.checked = false;
  input.onchange();
  overlay.draw(ctx, 0, 360, 0, 1);
  assert.equal(overlay.inspect({ x: 180, y: 90 }), false);
  overlay.update(true, day);
  assert.ok(find('#events-key').hidden);
});
