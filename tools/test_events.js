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
