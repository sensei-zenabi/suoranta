const fs = require('node:fs');
const { observations, earthquakes, quakeFeed } = require('../map.js');

async function request(url, validate) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(40000) });
      if (!response.ok) throw Error('HTTP ' + response.status);
      return validate(await response.json());
    } catch (error) {
      if (attempt === 2) throw error;
      console.warn(error.message);
      await new Promise(resolve => setTimeout(resolve, 2000 * 2 ** attempt));
    }
  }
}

async function publish(folder, both = false) {
  const day = await request('https://www.budostack.com/data/day.json?t=' + Date.now(), info => {
    const day = info.layers?.latest ?? info.day;
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))) throw Error('Invalid day');
    return day;
  });
  if (!both) return publishNasa(folder, day);
  const results = await Promise.allSettled([publishNasa(folder, day), publishQuakes(folder, day)]);
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      const error = result.reason;
      const reason = /^HTTP [45][0-9]{2}$/.test(error?.message) ? error.message :
        error?.name === 'TimeoutError' ? 'Timeout' : error?.name === 'TypeError' ? 'Network error' : 'Invalid response';
      console.error('::warning::Event failure ' + (index ? 'USGS' : 'NASA EONET') + ' ' + day + ' ' + reason);
    }
  }
  if (results.every(r => r.status === 'rejected')) throw Error('Both event sources failed');
}

async function publishQuakes(folder, day) {
  const filename = folder + '/earthquakes.json';
  const previous = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename)) : null;
  const result = await request(quakeFeed, raw => {
    const data = earthquakes(raw, day);
    if (previous?.day > day || (previous?.day === day && (previous.retrieved > data.retrieved ||
        (previous.count && !data.count)))) throw Error('Refusing to regress USGS snapshot');
    return data;
  });
  console.log(day, result.count, 'USGS earthquakes, skipped', result.rejected);
  fs.writeFileSync(filename, JSON.stringify(result) + '\n');
}

async function publishNasa(folder, day) {
  const start = Date.parse(day);
  const end = start + 86400000;
  const filename = folder + '/events.json';
  const previous = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename)) : null;
  if (previous?.day > day) throw Error('Refusing to revert map day');
  const url = 'https://eonet.gsfc.nasa.gov/api/v3/events/geojson?status=all&start=' +
    day + '&end=' + new Date(end).toISOString().slice(0, 10);
  const result = await request(url, data => {
    let rejected = 0;
    const features = [];
    for (const feature of data.features ?? []) {
      try {
        if (observations({ type: 'FeatureCollection', features: [feature] }, start, end).length)
          features.push(feature);
      } catch { rejected++; }
    }
    const count = observations(data, start, end).length;
    if (!count && (rejected || (previous?.day === day && previous.count)))
      throw Error('Suspicious empty replacement');
    return { day, retrieved: new Date().toISOString(), count, rejected, type: 'FeatureCollection', features };
  });
  console.log(day, result.count, 'events, skipped', result.rejected);
  fs.writeFileSync(filename, JSON.stringify(result) + '\n');
}
if (require.main === module) publish(process.argv[2], true).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
module.exports = { publish };
