// NASA EONET observations and optional map overlay.
{
  const api = 'https://eonet.gsfc.nasa.gov/api/v3/events/';
  const styles = new Map(Object.entries({
    wildfires: ['F', '#ff975d'], floods: ['W', '#75caff'], severeStorms: ['S', '#dbacff'],
    seaLakeIce: ['I', '#bbffff'], volcanoes: ['V', '#ff7682'], earthquakes: ['Q', '#ffc569'],
    drought: ['D', '#e9c485'], dustHaze: ['H', '#e1d1ae'], landslides: ['L', '#dda98a'],
    snow: ['N', '#fff'], tempExtremes: ['T', '#ff99d9'], waterColor: ['C', '#66edcc'],
    manmade: ['M', '#bdc6d6'], other: ['O', '#c4f98b'],
  }));

  function observations(data, start, end) {
    if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw Error('Invalid collection');
    const groups = new Map();
    function parse({ properties: p, geometry: g }) {
      const category = p.categories[0];
      if (typeof p.id !== 'string' || typeof p.title !== 'string' || typeof category?.title !== 'string' ||
          !Array.isArray(g.coordinates) || !g.coordinates.length) throw Error('Invalid event');
      const accepted = [];
      function add(point, date, rings) {
        // EONET geometryDates uses UTC without a timezone suffix.
        const time = Date.parse(typeof date === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(date)
          ? date.replace(' ', 'T') + 'Z' : date);
        const valid = xy => Array.isArray(xy) && Number.isFinite(xy[0]) && Number.isFinite(xy[1]) &&
          Math.abs(xy[0]) <= 180 && Math.abs(xy[1]) <= 90;
        if (!Number.isFinite(time) || !valid(point) || rings?.some(r => r.length < 4 || !r.every(valid)))
          throw Error('Invalid observation');
        if (time < start || time >= end) return;
        accepted.push({ p, category, time, point, rings, style: styles.get(category.id) || ['?', '#fff'] });
      }
      const coords = g.coordinates;
      switch (g.type) {
        case 'Point': add(coords, p.date); break;
        case 'Polygon': add(coords[0][0], p.date, coords); break;
        case 'MultiPolygon': coords.forEach(rings => add(rings[0][0], p.date, rings)); break;
        case 'LineString':
        case 'MultiPoint':
          coords.forEach((point, i) => add(point, p.geometryDates?.[i] ?? p.date));
          break;
        default: throw Error('Unsupported geometry');
      }
      if (accepted.length) groups.set(p.id, (groups.get(p.id) || []).concat(accepted));
    }
    let rejected = 0;
    for (const feature of data.features) {
      try { parse(feature); } catch { rejected++; }
    }
    if (rejected && !groups.size) throw Error('No usable observations');
    return [...groups.values()].map(group => group.sort((a, b) => a.time - b.time));
  }

  const quakeFeed = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson';
  function earthquakes(raw, day) {
    const start = Date.parse(day), end = start + 86400000;
    const generated = raw?.metadata?.generated;
    if (raw?.type !== 'FeatureCollection' || !Array.isArray(raw.features) ||
        !Number.isSafeInteger(generated) || generated < end || generated > Date.now() + 300000 ||
        generated - start > 7 * 86400000 || raw.metadata.count !== raw.features.length)
      throw Error('Incomplete USGS feed or period');
    const events = new Map();
    let rejected = 0;
    for (const f of raw.features) {
      const p = f?.properties;
      if (p?.type && p.type !== 'earthquake') continue;
      if (p?.type !== 'earthquake' || !Number.isSafeInteger(p.time) || !Number.isFinite(p.mag) ||
          typeof f.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(f.id) ||
          f.geometry?.type !== 'Point' || !Array.isArray(f.geometry.coordinates)) {
        rejected++;
        continue;
      }
      if (p.mag < 4.5 || p.time < start || p.time >= end) continue;
      const [x, y, depth] = f.geometry.coordinates;
      if (![x, y].every(Number.isFinite) || Math.abs(x) > 180 || Math.abs(y) > 90) {
        rejected++;
        continue;
      }
      events.set(f.id, {
        type: 'Feature', geometry: { type: 'Point', coordinates: [x, y] },
        properties: {
          id: 'usgs:' + f.id, title: 'M ' + p.mag + ' · ' + (typeof p.place === 'string' ? p.place : 'Earthquake'),
          date: new Date(p.time).toISOString(), magnitudeValue: p.mag,
          magnitudeUnit: typeof p.magType === 'string' ? p.magType : '',
          depthKm: Number.isFinite(depth) ? depth : null,
          categories: [{ id: 'earthquakes', title: 'Earthquakes (M4.5+)' }],
          sources: [{ id: 'U.S. Geological Survey', url: 'https://earthquake.usgs.gov/earthquakes/eventpage/' + f.id }]
        }
      });
    }
    if (rejected && !events.size) throw Error('Invalid USGS records');
    return { day, type: 'FeatureCollection', retrieved: new Date(generated).toISOString(),
      count: events.size, rejected, features: [...events.values()] };
  }

  if (typeof module !== 'undefined') module.exports = { observations, earthquakes, quakeFeed };

  async function retrieve(url) {
    const response = await fetch(url, { cache: 'no-cache', signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw Error('HTTP ' + response.status);
    return response.json();
  }

  globalThis.createNaturalEvents = ({ record, scheduleDraw, projectLatitude, worldWidth, utc }) => {
    const toggle = document.querySelector('#events-toggle');
    const key = document.querySelector('#events-key');
    const status = document.querySelector('#events-status');
    const categories = document.querySelector('#events-categories');
    const info = document.querySelector('#event-info');
    let enabled = false, period, dataset, pending, failed = false;
    const hidden = new Set();
    const cacheKey = 'budostack-eonet-v2';
    let hits = [], retry, attempts = 0;
    const current = () => period && dataset?.valid === period.valid;

    let seismic, seismicPending, seismicFailed, seismicTimer, seismicAttempts = 0;
    const seismicKey = 'budostack-usgs-v1';
    function decodeQuakes(data) {
      const { valid, end } = period;
      const stamp = Date.parse(data.retrieved);
      if (data.day !== valid.slice(0, 10) || !(stamp >= Date.parse(end)) || stamp > Date.now() + 300000)
        throw Error('USGS period mismatch');
      const groups = observations(data, Date.parse(valid), Date.parse(end));
      if (groups.length !== data.count || groups.some(([i]) => i.category.id !== 'earthquakes' ||
          !i.p.id.startsWith('usgs:') || !(i.p.magnitudeValue >= 4.5))) throw Error('Invalid USGS snapshot');
      return { groups, retrieved: data.retrieved, rejected: data.rejected };
    }
    async function refreshQuakes() {
      if (!enabled || !period || toggle.hidden || seismicPending === period.valid) return;
      clearTimeout(seismicTimer);
      const { valid } = period;
      seismicPending = valid;
      try {
        let data, next;
        try {
          data = await retrieve('https://raw.githubusercontent.com/sensei-zenabi/suoranta/natural-events/earthquakes.json');
          if (period?.valid !== valid) return;
          next = decodeQuakes(data);
        } catch (error) {
          if (period?.valid !== valid || seismic) throw error;
          data = earthquakes(await retrieve(quakeFeed), valid.slice(0, 10));
          if (period?.valid !== valid) return;
          next = decodeQuakes(data);
        }
        if (!seismic || next.retrieved >= seismic.retrieved) {
          seismic = next;
          try { localStorage.setItem(seismicKey, JSON.stringify(data)); } catch {}
        }
        seismicFailed = false;
        seismicAttempts = 0;
        record('USGS · ' + seismic.groups.length + ' earthquakes M4.5+ for ' + data.day);
      } catch (error) {
        if (period?.valid !== valid) return;
        seismicFailed = true;
        record('USGS · ' + error.message, 'FAIL');
        if (seismicAttempts < 4) seismicTimer = setTimeout(refreshQuakes, 15000 * 2 ** seismicAttempts++);
      } finally {
        if (seismicPending === valid) seismicPending = undefined;
        display();
      }
    }
    function visibleSources() {
      const nasa = current() ? dataset.groups : [];
      return seismic ? nasa.filter(([i]) => i.category.id !== 'earthquakes').concat(seismic.groups) : nasa;
    }
    function summary(label, source, error) {
      if (!source) return label + (error ? ' unavailable' : ' loading…');
      return label + ' ' + source.groups.length + ' · ' + utc(source.retrieved) + ' UTC' +
        (error ? ' · Saved' : '') + (source.direct ? ' · Direct' : '') +
        (Date.now() - Date.parse(source.retrieved) > 10800000 ? ' · Delayed' : '') +
        (source.rejected ? ' · Some records skipped' : '');
    }

    function display() {
      key.hidden = toggle.hidden || !enabled;
      hits = [];
      categories.replaceChildren();
      const groups = visibleSources();
      status.textContent = !period ? 'Waiting for map period' :
        summary('NASA', current() ? dataset : null, failed) + ' | ' + summary('USGS M4.5+', seismic, seismicFailed) +
        (groups.length ? ' · Tap a marker for details' : current() && seismic ? ' · No observations for this period' : '');
      if (groups.length) {
        const seen = new Set();
        for (const [{ category, style }] of groups) {
          if (seen.has(category.id)) continue;
          seen.add(category.id);
          const item = document.createElement('label');
          const input = document.createElement('input');
          input.type = 'checkbox';
          input.checked = !hidden.has(category.id);
          input.onchange = () => {
            if (input.checked) hidden.delete(category.id);
            else hidden.add(category.id);
            hits = [];
            scheduleDraw();
          };
          item.append(input);
          const badge = document.createElement('b');
          badge.textContent = style[0];
          badge.style.background = style[1];
          item.append(badge, ' ' + category.title);
          categories.append(item);
        }
      }
      scheduleDraw();
    }

    function decode(data) {
      const { valid, end } = period;
      const timestamp = Date.parse(data.retrieved);
      if (data.day !== valid.slice(0, 10) || !(timestamp >= Date.parse(end)) ||
          timestamp > Date.now() + 300000) throw Error('Wrong event period or timestamp');
      const groups = observations(data, Date.parse(valid), Date.parse(end));
      if (groups.length !== data.count || (!groups.length && current() && dataset.groups.length))
        throw Error('Inconsistent event count');
      return { valid, groups, direct: data.direct, retrieved: data.retrieved, rejected: data.rejected };
    }

    async function refresh() {
      if (!period || !enabled || toggle.hidden || pending === period.valid) return;
      clearTimeout(retry);
      const { valid } = period;
      pending = valid;
      try {
        let data, next;
        try {
          data = await retrieve('https://raw.githubusercontent.com/sensei-zenabi/suoranta/natural-events/events.json');
          if (period?.valid !== valid) return;
          next = decode(data);
        } catch (error) {
          if (period?.valid !== valid || current()) throw error;
          record('NASA EONET · Shared snapshot unavailable · Trying NASA directly', 'FAIL');
          const day = valid.slice(0, 10);
          const raw = await retrieve(api + 'geojson?status=all&start=' + day + '&end=' + period.end.slice(0, 10));
          if (period?.valid !== valid) return;
          const count = observations(raw, Date.parse(valid), Date.parse(period.end)).length;
          data = { ...raw, day, count, retrieved: new Date().toISOString(), direct: true };
          next = decode(data);
        }
        if (!current() || dataset.direct || next.retrieved >= dataset.retrieved) {
          dataset = next;
          try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch {}
        }
        attempts = 0;
        failed = false;
        record('NASA EONET · ' + dataset.groups.length + ' events for ' + data.day);
      } catch (error) {
        if (period?.valid !== valid) return;
        failed = true;
        record('NASA EONET · ' + error.message + (current() ? ' · Saved data retained' : ''), 'FAIL');
        if (attempts < 4) retry = setTimeout(refresh, 15000 * 2 ** attempts++);
      } finally {
        if (pending === valid) pending = undefined;
        display();
      }
    }

    toggle.hidden = false;
    toggle.onclick = () => setEnabled(!enabled);
    function setEnabled(value) {
      enabled = value;
      if (enabled) { attempts = seismicAttempts = 0; refresh(); refreshQuakes(); }
      toggle.setAttribute('aria-pressed', String(enabled));
      toggle.querySelector('strong').textContent = enabled ? 'ON' : 'OFF';
      display();
    }
    setInterval(() => { refresh(); refreshQuakes(); }, 600000);

    function update(ocean, snapshot) {
      const returning = toggle.hidden && !ocean;
      toggle.hidden = ocean;
      const changed = period?.valid !== snapshot?.valid;
      period = snapshot;
      if (changed) {
        failed = false;
        attempts = 0;
        seismic = undefined;
        seismicFailed = false;
        seismicAttempts = 0;
        dataset = undefined;
        if (period) {
          try { seismic = decodeQuakes(JSON.parse(localStorage.getItem(seismicKey))); } catch {}
          try { dataset = decode(JSON.parse(localStorage.getItem(cacheKey))); } catch {}
        }
      }
      if (changed || returning) { refresh(); refreshQuakes(); }
      display();
    }

    function draw(ctx, left, right, top, factor) {
      hits = [];
      if (!enabled || (!current() && !seismic) || !(factor > 0)) return;
      ctx.save();
      try {
        ctx.translate(left, top);
        ctx.scale(1 / factor, 1 / factor);
        const span = worldWidth * factor;
        const width = (right - left) * factor;
        const markers = [];
        const projectX = lon => ((lon + 180) * worldWidth / 360 - left) * factor;
        const projectY = lat => (projectLatitude(lat) - top) * factor;
        // Unwrap successive vertices across the date line, then repeat visible copies.
        function path(lines, polygon, item) {
          let min = Infinity, max = -Infinity;
          const origin = projectX(lines[0][0][0]);
          const projected = lines.map(line => {
            let previous = origin;
            return line.map(([lon, lat]) => {
              const x = projectX(lon);
              previous = x + Math.round((previous - x) / span) * span;
              min = Math.min(min, previous);
              max = Math.max(max, previous);
              return [previous, projectY(lat)];
            });
          });
          for (let offset = -Math.floor(max / span) * span; min + offset <= width; offset += span) {
            const shape = new Path2D();
            for (const line of projected) {
              line.forEach(([x, y], i) => i ? shape.lineTo(x + offset, y) : shape.moveTo(x + offset, y));
              if (polygon) shape.closePath();
            }
            if (polygon) {
              ctx.fillStyle = item.style[1] + '55';
              ctx.fill(shape, 'evenodd');
            }
            ctx.strokeStyle = '#10191f';
            ctx.lineWidth = 4;
            ctx.stroke(shape);
            ctx.strokeStyle = item.style[1];
            ctx.lineWidth = 2;
            ctx.stroke(shape);
            hits.push({ shape, polygon, item });
          }
        }
        for (const group of visibleSources()) {
          if (hidden.has(group[0].category.id)) continue;
          const track = group.filter(item => !item.rings);
          if (track.length > 1) path([track.map(i => i.point)], false, track.at(-1));
          for (const item of group) {
            if (item.rings) path(item.rings, true, item);
            const [lon, lat] = item.point;
            const y = projectY(lat);
            const first = projectX(lon);
            for (let x = first - Math.floor((first + 10) / span) * span; x <= width + 10; x += span)
              markers.push({ x, y, item });
          }
        }
        ctx.font = 'bold 12px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#10191f';
        const clusters = [];
        for (const marker of markers) {
          const nearby = clusters.find(c => Math.hypot(c.x - marker.x, c.y - marker.y) < 19);
          if (nearby) nearby.items.push(marker.item);
          else clusters.push({ ...marker, items: [marker.item] });
        }
        for (const marker of clusters) {
          const { x, y, item } = marker;
          ctx.beginPath();
          ctx.arc(x, y, 9, 0, Math.PI * 2);
          ctx.fillStyle = marker.items.length > 1 ? "#ffffff" : item.style[1];
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#10191f';
          ctx.fillText(marker.items.length > 1 ? String(marker.items.length) : item.style[0], x, y, 16);
          hits.push(marker);
        }
      } catch {
        hits = [];
        record('NASA EONET drawing failed', 'FAIL');
        setEnabled(false);
      } finally {
        ctx.restore();
      }
    }

    const probe = document.createElement('canvas').getContext('2d');
    probe.lineWidth = 16;
    function inspect({ x, y }) {
      let nearest = 20, selected;
      for (const hit of hits) {
        if (hit.shape) {
          if ((hit.polygon && probe.isPointInPath(hit.shape, x, y, 'evenodd')) ||
              probe.isPointInStroke(hit.shape, x, y)) selected = hit.items || [hit.item];
        } else {
          const distance = Math.hypot(x - hit.x, y - hit.y);
          if (distance <= nearest) {
            nearest = distance;
            selected = hit.items || [hit.item];
          }
        }
      }
      if (!selected) return false;
      if (selected.length === 1) showDetails(selected[0]);
      else {
        selection = null;
        info.querySelector('h2').textContent = selected.length + ' observations';
        info.querySelector('p').textContent = 'Select an observation';
        const list = info.querySelector('div');
        list.replaceChildren();
        for (const item of selected) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = item.p.title + ' · ' + utc(item.time) + ' UTC';
          button.onclick = () => { info.close(); showDetails(item); };
          list.append(button);
        }
        info.showModal();
      }
      return true;
    }

    let selection;
    async function showDetails(item) {
      selection = item;
      const { p, time, category } = item;
      const links = info.querySelector('div');
      const usgs = p.id.startsWith('usgs:');
      const url = api + encodeURIComponent(p.id);
      function render(measurement, sources) {
        const value = measurement?.magnitudeValue;
        info.querySelector('p').textContent = category.title + '\n' + utc(time) + ' UTC' +
          (value == null ? '' : '\nMagnitude ' + value + ' ' + (measurement.magnitudeUnit || '')) +
          (usgs && Number.isFinite(p.depthKm) ? '\nDepth ' + p.depthKm + ' km' : '');
        links.replaceChildren();
        for (const source of [...(Array.isArray(sources) ? sources : []), usgs ? null : { id: 'NASA EONET', url }]) {
          if (typeof source?.url !== 'string' || !/^https?:\/\//i.test(source?.url)) continue;
          const a = document.createElement('a');
          a.href = source.url.replaceAll('&amp;', '&');
          a.textContent = source.id || 'Original source';
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          links.append(a);
        }
      }
      info.querySelector('h2').textContent = p.title;
      render(p, p.sources);
      info.showModal();
      if (!usgs && (p.geometryDates || !p.sources?.length)) {
        try {
          const details = await retrieve(url);
          const measurement = details.geometry.find(g => Date.parse(g.date) === time);
          if (selection === item) render(measurement ?? p, details.sources ?? p.sources);
          record('NASA EONET details retrieved · ' + p.id);
        } catch {
          record('NASA EONET details unavailable · ' + p.id, 'FAIL');
        }
      }
    }
    return { update, draw, inspect };
  };
}

// Grids start at 180 W, 90 N and have one sample every quarter degree.
async function decodeSurface(blob, layer, day) {
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  const end = bytes.indexOf(10);
  if (end < 0 || end > 512) throw Error('Invalid header');
  const h = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)));
  const solar = layer === 'solar';
  const snow = layer === 'snow' || layer === 'snow-normal';
  if (layer === 'snow-normal' && (h.baseline !== '1991-2020' || h.source !== 'ERA5' ||
      h.samples !== (day.endsWith('-02-29') ? 32 : 120))) throw Error('Invalid snow baseline');
  const size = 1440 * 721;
  if (h.version !== (solar ? 2 : 1) || h.day !== day || h.layer !== layer ||
      JSON.stringify(h.cycles) !== '[0,6,12,18]' ||
      bytes.length !== end + 1 + size * (solar || snow ? 2 : 1) ||
      !(Date.parse(h.retrieved) >= Date.parse(day) + 86400000)) throw Error('Wrong grid or UTC period');
  const view = new DataView(bytes.buffer, end + 1);
  const values = solar ? new Float32Array(size) : snow ? new Uint16Array(size) : bytes.subarray(end + 1);
  for (let i = 0; i < size; i++) {
    if (snow) {
      values[i] = view.getUint16(2 * i, true);
      if (values[i] > 60000 && values[i] !== 65535 &&
          !(layer === 'snow-normal' && h.iceScreen === 1 && values[i] === 65534)) throw Error('Invalid snow depth');
      continue;
    }
    if (solar) values[i] = view.getUint16(2 * i, true) / 10;
    if (solar ? values[i] > 800 : values[i] > 100 && values[i] !== 255) throw Error('Invalid surface value');
  }
  return values;
}
// Conservative mixing allowance around the IFS permanent-ice reference.
function iceReference(normal) {
  return Math.abs(normal - 100000 / 3) <= 10000 / 3;
}

function snowDifference(current, normal) {
  if (normal === 65534 && Number.isInteger(current) && current >= 0 && current <= 60000) return 'N/A';
  if (![current, normal].every(n => Number.isInteger(n) && n >= 0 && n <= 60000)) return '—';
  if (iceReference(normal)) return 'N/A';
  const mm = current - normal;
  return (mm > 0 ? '+' : '') + (mm / 10).toFixed(1) + ' cm';
}
if (typeof module !== 'undefined') Object.assign(module.exports, { decodeSurface, snowDifference });

if (typeof document !== "undefined") {
  const activity = document.querySelector('#activity');
  const list = document.querySelector('#activity-list');
  const filter = document.querySelector('#activity-filter');
  const activityState = document.querySelector('#activity-state');
  let events = [];
  let serial = 0;
  let loading = false;
  let unavailable = false;
  let lastShared;
  const utc = value => new Date(value).toISOString().slice(0, 19).replace('T', ' ');

  function failureDetail(error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'Request timed out';
    if (error instanceof SyntaxError) return 'Invalid JSON';
    if (error instanceof TypeError) return 'Network or decoding error';
    if (/^HTTP [45][0-9]{2}$/.test(error?.message)) return error.message;
    const known = ['Invalid snapshot header', 'Invalid daily data', 'Invalid snapshot data file',
      'Older cached map', 'Daily map still propagating', 'Invalid publication date', 'Invalid history format'];
    return known.includes(error?.message) ? error.message : 'Unexpected response or display error';
  }

  function renderActivity() {
    if (activity.hidden) return;
    const visible = events.filter(([, id, status]) => {
      if (filter.value === 'fail') return status === 'FAIL' || status === 'STOP' || status === 'WARN';
      if (filter.value === 'all') return true;
      return id.startsWith('tab') === (filter.value === 'local');
    });
    const age = lastShared ? 'Last shared event ' + utc(lastShared) + ' UTC' : 'No shared events yet';
    activityState.textContent = (unavailable ? 'History unavailable · ' : loading ? 'Checking… · ' : '') +
      age + ' · ' + visible.length + ' shown';
    const fragment = document.createDocumentFragment();
    for (const [time, id, status, message] of visible.slice().reverse()) {
      const row = document.createElement('div');
      row.append(document.createElement('time'), document.createElement('small'),
        document.createElement('strong'), document.createElement('span'));
      row.children[0].dateTime = time;
      row.children[0].textContent = utc(time);
      row.children[1].textContent = id.startsWith('tab') ? 'TAB' : 'SHARED';
      row.children[2].textContent = status;
      row.children[2].className = status;
      row.children[3].textContent = message;
      const job = /^(\d+)\.\d+\.(\d+)$/.exec(id);
      if (job && ['FAIL', 'STOP', 'WARN'].includes(status)) {
        const link = document.createElement('a');
        link.href = 'https://github.com/sensei-zenabi/suoranta/actions/runs/' + job[1] + '/job/' + job[2];
        link.textContent = 'Job ' + job[2];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        row.children[3].append(' · ', link);
      }
      fragment.append(row);
    }
    if (!visible.length) fragment.append(Object.assign(document.createElement('p'), { textContent: 'No matching events.' }));
    const top = list.scrollTop, height = list.scrollHeight;
    list.replaceChildren(fragment);
    list.scrollTop = top ? top + list.scrollHeight - height : 0;
  }

  function record(message, status = 'OK') {
    events.push([new Date().toISOString(), 'tab' + ++serial, status, message]);
    events = events.slice(-1000);
    renderActivity();
  }

  async function loadActivity() {
    if (loading || activity.hidden || document.hidden) return;
    loading = true;
    let detail;
    try {
      const response = await fetch('https://raw.githubusercontent.com/sensei-zenabi/suoranta/map-logs/events.json',
        { cache: 'no-cache', signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error('HTTP ' + response.status);
      const rows = await response.json();
      if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && row.length === 4 &&
          row.every(v => typeof v === 'string') && Number.isFinite(Date.parse(row[0])))) throw Error('Invalid history format');
      const merged = new Map(events.map(row => [row[1], row]));
      for (const row of rows) merged.set(row[1], row);
      events = Array.from(merged.values()).sort((a, b) => Date.parse(a[0]) - Date.parse(b[0])).slice(-1000);
      lastShared = rows.at(-1)?.[0];
      unavailable = false;
    } catch (error) {
      detail = failureDetail(error);
      unavailable = true;
    } finally {
      loading = false;
      record(unavailable ? 'Shared history check failed · ' + detail : 'Shared history checked', unavailable ? 'FAIL' : 'OK');
    }
  }
  filter.onchange = () => { list.scrollTop = 0; renderActivity(); };
  setInterval(loadActivity, 60000);
  record('Page initialized');
  const canvas = document.querySelector('#map');
  const ctx = canvas.getContext('2d');
  const landCanvas = document.querySelector('#ocean-land');
  const landCtx = landCanvas.getContext('2d');
  const view = document.querySelector('#viewport');
  const tooltip = document.querySelector('#tooltip');
  const tipTemperature = document.querySelector('#tip-temperature');
  const tipAnomaly = document.querySelector('#tip-anomaly');
  const tipLocation = document.querySelector('#tip-location');
  const tipWind = document.querySelector('#tip-wind');
  const tipWindSpeed = document.querySelector('#tip-wind-speed');
  const tipWindDirection = document.querySelector('#tip-wind-direction');
  const windToggle = document.querySelector('#wind-toggle');
  const windState = document.querySelector('#wind-state');
  const enableMotion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const modes = {
    atmosphere: {
      file: 'latest', global: 'budostackSnapshot', enabled: enableMotion,
      title: 'Global temperature anomaly',
      description: 'Daily mean 2-meter air temperature compared with the 1991–2020 daily average.',
      source: 'NOAA GFS', layer: 'Wind', temperature: 'Mean temperature', legend: 'Temperature anomaly',
      limit: 10, resolution: 100, calm: 0.05, motion: 1,
    },
    ocean: {
      file: 'ocean', global: 'budostackOceanSnapshot', enabled: enableMotion,
      title: 'Sea surface temperature anomaly',
      description: 'Daily sea surface temperature compared with the 1991–2020 daily average.',
      source: 'NOAA OISST / RTOFS', layer: 'Current', temperature: 'Daily SST', legend: 'SST anomaly',
      limit: 5, resolution: 1000, calm: 0.01, motion: 12, trailSpacing: 1.25,
      trailStyle: { historyTicks: 7, opacity: 0.84 },
    },
  };
  const modeButtons = document.querySelectorAll('.mode-selector button');
  let mode = modes.atmosphere;
  const isOcean = () => mode === modes.ocean;
  const output = document.querySelector('#inspection');
  const status = document.querySelector('#status');
  const statusText = document.querySelector('#status-text');
  const periodStart = document.querySelector('#period-start');
  const periodEnd = document.querySelector('#period-end');
  const points = new Map();
  const worldWidth = 1440;
  const gridRows = 721;
  const missing = -32768;
  const radians = Math.PI / 180;
  const millerScale = worldWidth / (2 * Math.PI * 0.8);
  const pole = millerScale * Math.asinh(Math.tan(0.8 * Math.PI / 2));
  const worldHeight = 2 * pole;
  const baseMaxZoom = 16;
  const fallbackRings = globalThis.budostackWorld;
  let detailedRings;
  let fallbackBoundaries;
  let detailedBoundaries;
  let detailedPolygons;
  let loadingDetailedBoundaries = false;
  let snapshot;
  let location;
  let scale;
  let center = { x: worldWidth / 2, y: pole };
  let pixelRatio = 1;
  let redrawPending = false;
  let dragged = false;
  // Measure displacement from first contact in CSS pixels, independent of screen density.
  const touchSlop = 10;
  const withinTap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) <= touchSlop;

  const mod = (value, range) => ((value % range) + range) % range;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const projectLatitude = lat => pole - millerScale * Math.asinh(Math.tan(lat * radians * 0.8));
  const unprojectLatitude = y => Math.atan(Math.sinh((pole - y) / millerScale)) / (radians * 0.8);
  const gridRow = y => clamp(Math.round((90 - unprojectLatitude(y)) * 4), 0, gridRows - 1);
  const width = () => canvas.width / pixelRatio;
  const height = () => canvas.height / pixelRatio;
  const fitZoom = () => Math.min(width() / worldWidth, height() / worldHeight);
  // Give narrow screens comparable geographic detail at maximum zoom.
  const maxZoom = () => clamp(baseMaxZoom / fitZoom(), baseMaxZoom, 64);
  const fillZoom = () => Math.max(width() / worldWidth, height() / worldHeight);
  const zoom = () => scale === undefined ? fillZoom() : scale * fitZoom();

  function screenPoint(event) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  function mapCamera() {
    const factor = zoom();
    return {
      left: center.x - width() / (2 * factor),
      top: center.y - height() / (2 * factor),
      factor,
      bottom: worldHeight,
    };
  }

  function worldPoint(point) {
    const { left, top, factor } = mapCamera();
    return { x: left + point.x / factor, y: top + point.y / factor };
  }

  function bilinear(grid, start, end, left, right, fx, fy, nearest) {
    const tl = grid[start + left];
    const tr = grid[start + right];
    const bl = grid[end + left];
    const br = grid[end + right];
    if (nearest !== undefined && (tl === missing || tr === missing || bl === missing || br === missing)) {
      return grid[nearest];
    }
    return (tl * (1 - fx) + tr * fx) * (1 - fy) + (bl * (1 - fx) + br * fx) * fy;
  }

  function windAt(x, y, vector = {}, inspectSpeed = false) {
    if (!snapshot?.east || y < 0 || y > worldHeight) return;
    const lat = unprojectLatitude(y);
    const offset = isOcean() ? 0.5 : 0;
    const lastRow = snapshot.height - 1;
    const column = mod(x - offset, worldWidth);
    const row = clamp((90 - lat) * 4 - offset, 0, lastRow);
    const left = Math.floor(column);
    const right = (left + 1) % worldWidth;
    const top = Math.floor(row);
    const bottom = Math.min(top + 1, lastRow);
    const fx = column - left;
    const fy = row - top;
    const first = top * worldWidth;
    const second = bottom * worldWidth;
    const nearest = Math.round(row) * worldWidth + Math.round(column) % worldWidth;
    if (snapshot.east[nearest] === missing || snapshot.north[nearest] === missing ||
        (inspectSpeed && snapshot.speeds[nearest] === missing)) return;
    vector.east = bilinear(snapshot.east, first, second, left, right, fx, fy, nearest) / mode.resolution;
    vector.north = bilinear(snapshot.north, first, second, left, right, fx, fy, nearest) / mode.resolution;
    if (inspectSpeed) {
      vector.meanSpeed = bilinear(snapshot.speeds, first, second, left, right, fx, fy, nearest) / mode.resolution;
    }
    vector.lat = lat;
    vector.speed = Math.sqrt(vector.east * vector.east + vector.north * vector.north);
    return vector;
  }

  const windVector = {};
  function windMotion(x, y, velocity) {
    const vector = windAt(x, y, windVector);
    if (!vector) return false;
    if (vector.speed < mode.calm) {
      velocity.x = 0;
      velocity.y = 0;
      return true;
    }

    // Convert geographic tangent directions to the local Miller map direction.
    const latitude = vector.lat * radians;
    const dy = -vector.north * Math.max(0.00001, Math.cos(latitude)) / Math.cos(latitude * 0.8);
    const length = Math.sqrt(vector.east * vector.east + dy * dy);
    velocity.x = vector.east / length * vector.speed * mode.motion;
    velocity.y = dy / length * vector.speed * mode.motion;
    return true;
  }

  let windOverlay;
  try {
    windOverlay = globalThis.createFlowOverlay(document.querySelector('#wind-trails'), {
      sample: windMotion,
      getCamera: mapCamera,
      getSpacingScale: () => mode.trailSpacing ?? 1,
      getTrailStyle: () => mode.trailStyle,
    });
  } catch (error) {
    console.error(error);
  }
  record(windOverlay ? 'Flow overlay ready' : 'Flow overlay unavailable', windOverlay ? 'OK' : 'FAIL');
  delete globalThis.createFlowOverlay;

  function updateWindOverlay() {
    const available = Boolean(snapshot?.east && windOverlay);
    const active = available && mode.enabled && activity.hidden;
    const layer = mode.layer;
    windToggle.disabled = !available;
    windToggle.title = windOverlay ? (available ? `Toggle ${layer.toLowerCase()} animation` : `${layer} data unavailable`) :
      `${layer} animation requires WebGL`;
    windToggle.setAttribute('aria-pressed', active);
    windState.textContent = active ? 'ON' : 'OFF';
    windOverlay?.setEnabled(active);
    scheduleDraw();
    updateInspection();
  }

  windToggle.onclick = () => {
    mode.enabled = !mode.enabled;
    record(mode.layer + (mode.enabled ? ' overlay enabled' : ' overlay disabled'));
    updateWindOverlay();
  };

  function constrain() {
    if (scale !== undefined) scale = Math.min(scale, maxZoom());
    const halfHeight = Math.min(worldHeight / 2, height() / (2 * zoom()));
    center.y = clamp(center.y, halfHeight, worldHeight - halfHeight);
  }

  function prepareLayer(ctx, left, top, right, factor) {
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.clearRect(0, 0, width(), height());
    ctx.translate(-left * factor, -top * factor);
    ctx.scale(factor, factor);

    ctx.save();
    ctx.beginPath();
    ctx.rect(left - 1, 0, right - left + 2, worldHeight);
    ctx.clip();
  }

  // Optional surface rasters never participate in the base map load promise.
  const surfaces = ['solar', 'ice', 'snow', 'snow-normal'].map(name => ({
    name, button: name.startsWith('snow') ? null : document.querySelector('#' + name + '-toggle'),
    tip: document.querySelector('#tip-' + name), enabled: false, attempts: 0,
  }));
  const [solarLayer, iceLayer, snowLayer, normalLayer] = surfaces;
  const iceMask = new Uint8Array(worldWidth * gridRows);
  const runs = globalThis.budostackGlaciers;
  const maskReady = Array.isArray(runs) && runs.length > 0 && runs.length % 2 === 0 &&
    runs.every((n, i) => Number.isInteger(n) && n >= 0 && n <= iceMask.length && (!i || n > runs[i - 1]));
  if (maskReady) {
    for (let i = 0; i < runs.length; i += 2) iceMask.fill(1, runs[i], runs[i + 1]);
  } else record('Glacier mask missing · snow anomalies unavailable', 'FAIL');

  const solarColors = ['#191b42', '#554395', '#ad447b', '#ef7045', '#ffbc47', '#fff7b2'];
  const solarKey = document.querySelector('#solar-key');
  solarKey.querySelector('.scale').style.backgroundImage = 'linear-gradient(90deg,' + solarColors.join(',') + ')';

  function surfaceRaster(name, values) {
    const solar = name === 'solar';
    const snow = name === 'snow';
    const threshold = snow ? 10 : 15;
    const noData = snow ? 65535 : 255;
    const image = document.createElement('canvas');
    image.width = worldWidth + 1;
    image.height = Math.ceil(worldHeight);
    const painter = image.getContext('2d');
    const pixels = painter.createImageData(image.width, image.height);
    const rgb = solarColors.map(color => color.slice(1).match(/../g).map(hex => parseInt(hex, 16)));
    const palette = Array.from({ length: 501 }, (_, n) => {
      const k = Math.min(4, Math.floor(n / 100));
      return rgb[k].map((c, i) => Math.round(c + (rgb[k + 1][i] - c) * (n / 100 - k)));
    });
    for (let y = 0; y < image.height; y++) {
      const row = gridRow((y + 0.5) * worldHeight / image.height) * worldWidth;
      for (let x = 0; x < image.width; x++) {
        const n = values[row + x % worldWidth];
        const i = (y * image.width + x) * 4;
        if (solar) {
          const color = palette[Math.min(Math.round(n), 500)];
          pixels.data[i] = color[0];
          pixels.data[i + 1] = color[1];
          pixels.data[i + 2] = color[2];
          pixels.data[i + 3] = 255;
        } else if (n >= threshold && n !== noData) {
          pixels.data.fill(255, i, i + 3);
          pixels.data[i + 3] = snow ? 55 + 0.3 * Math.min(n, 500) : 50 + 1.4 * n;
        }
      }
    }
    painter.putImageData(pixels, 0, 0);
    if (solar) return { image, values };
    const edge = new Path2D();
    for (let y = 0; y < gridRows; y++) {
      const north = projectLatitude(Math.min(90, 90 - (y - 0.5) / 4));
      const south = projectLatitude(Math.max(-90, 90 - (y + 0.5) / 4));
      for (let x = 0; x <= worldWidth; x++) {
        const i = y * worldWidth + x % worldWidth;
        if (values[i] < threshold || values[i] === noData) continue;
        const left = x - 0.5, right = x + 0.5;
        if (values[x === 0 || x === worldWidth ? i + worldWidth - 1 : i - 1] < threshold) {
          edge.moveTo(left, north); edge.lineTo(left, south);
        }
        if (values[x === worldWidth - 1 ? i - worldWidth + 1 : i + 1] < threshold) {
          edge.moveTo(right, north); edge.lineTo(right, south);
        }
        if (values[i - worldWidth] < threshold) {
          edge.moveTo(left, north); edge.lineTo(right, north);
        }
        if (values[i + worldWidth] < threshold) {
          edge.moveTo(left, south); edge.lineTo(right, south);
        }
      }
    }
    return { image, edge, values };
  }

  const activeSurface = s => s.enabled && snapshot &&
    s.day === snapshot.valid.slice(0, 10);
  function showSurfaces() {
    const labels = [];
    for (const s of surfaces) {
      if (s.button) {
        s.button.setAttribute('aria-pressed', String(s.enabled));
        s.button.querySelector('strong').textContent = s.enabled ? 'ON' : 'OFF';
      }
      if (!activeSurface(s)) continue;
      if (!s.grid) labels.push(s.name + (s.failed ? ' unavailable · retrying' : ' loading…'));
      else if (s === iceLayer) labels.push('White edge · sea ice ≥15%');
      else if (s === snowLayer) labels.push('Blue edge · land snow ≥1 cm');
    }
    const solar = Boolean(activeSurface(surfaces[0]) && surfaces[0].grid);
    solarKey.hidden = !solar;
    document.querySelector('.legend').hidden = solar;
    document.querySelector('#surface-status').textContent = labels.join(' · ');
    document.querySelector('#surface-controls').hidden = !snapshot;
    updateInspection();
    scheduleDraw();
  }

  async function loadSurface(s) {
    if (!activeSurface(s) || s.grid || s.pending) return;
    const day = s.day;
    const controller = new AbortController();
    s.pending = controller;
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const url = 'https://raw.githubusercontent.com/sensei-zenabi/suoranta/surface-data/' +
        s.name + '-' + day + (s.name === 'solar' ? '.v2.bin' : '.bin');
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw Error('HTTP ' + response.status);
      const values = await decodeSurface(await response.blob(), s.name, day);
      if (s.pending !== controller) return;
      if (s === normalLayer && maskReady) {
        let excluded = 0;
        for (let i = 0; i < values.length; i++) {
          if (values[i] === 65535) continue;
          if (iceMask[i] || iceReference(values[i]) || values[i] === 65534) {
            values[i] = 65534;
            excluded++;
          }
        }
        record('Snow baseline · ' + excluded + ' grid cells excluded for possible permanent ice', 'INFO');
      }
      s.grid = s === normalLayer ? { values } : surfaceRaster(s.name, values);
      s.failed = false;
      record((s === normalLayer ? 'ERA5 ' : 'GFS ') + s.name + ' validated · ' + day);
    } catch (error) {
      if (s.pending !== controller) return;
      s.failed = true;
      record((s === normalLayer ? 'ERA5 ' : 'GFS ') + s.name + ' unavailable · ' + day + ' · ' + error.message, 'FAIL');
      s.timer = setTimeout(() => loadSurface(s), Math.min(300000, 15000 * 2 ** s.attempts++));
    } finally {
      clearTimeout(timeout);
      if (s.pending === controller) {
        s.pending = null;
        showSurfaces();
      }
    }
  }

  function syncSurfaces() {
    for (const s of surfaces) {
      const day = snapshot?.valid.slice(0, 10);
      if (!day) continue;
      if (s.day !== day) {
        s.pending?.abort();
        Object.assign(s, { day, pending: null, grid: null, failed: false, attempts: 0 });
      }
      clearTimeout(s.timer);
      loadSurface(s);
    }
    showSurfaces();
  }
  for (const s of surfaces) {
    if (!s.button) continue;
    s.button.onclick = () => {
      s.enabled = !s.enabled;
      if (s === iceLayer) normalLayer.enabled = snowLayer.enabled = s.enabled;
      tooltip.hidden = true;
      syncSurfaces();
    };
  }

  let atmosphereSea;
  function paintSurface(target, { image, edge }, factor, sea) {
    if (sea) {
      if (!atmosphereSea) {
        atmosphereSea = new Path2D(sea);
        atmosphereSea.rect(0, 0, worldWidth, worldHeight);
      }
      target.clip(atmosphereSea, 'evenodd');
    }
    target.drawImage(image, -0.5, 0, image.width, worldHeight);
    if (edge) {
      target.lineWidth = 2.8 / factor;
      target.strokeStyle = '#143549';
      target.stroke(edge);
      target.lineWidth = 1.3 / factor;
      target.strokeStyle = '#ffffff';
      target.stroke(edge);
    }
  }

  function paintSurfaces(first, right, factor, cachedIce) {
    for (const s of surfaces) {
      if (s === normalLayer || s === snowLayer || !activeSurface(s) || !s.grid) continue;
      const sea = s === iceLayer && !isOcean() && (detailedBoundaries ?? fallbackBoundaries);
      for (let x = first; x < right; x += worldWidth) {
        ctx.save();
        ctx.translate(x, 0);
        if (s === iceLayer && cachedIce) ctx.drawImage(cachedIce, 0, 0, worldWidth, worldHeight);
        else paintSurface(ctx, s.grid, factor, sea);
        ctx.restore();
      }
    }
  }

  // Keep closed rings for fills and clipping. Stroke each undirected edge once.
  const outlineCache = new WeakMap();
  function mapOutlines(boundaries) {
    if (outlineCache.has(boundaries)) return outlineCache.get(boundaries);
    const detailed = boundaries === detailedBoundaries;
    const polygons = detailed ? detailedRings : fallbackRings;
    const edges = new Map();
    const keyOf = ([x, y], [u, v]) => x < u || (x === u && y < v)
      ? `${x},${y}:${u},${v}` : `${u},${v}:${x},${y}`;
    for (const polygon of polygons) {
      for (const ring of polygon) {
        let a = ring[ring.length - 1];
        for (const b of ring) {
          const key = keyOf(a, b);
          edges.set(key, edges.has(key) ? 'inland' : 'coast');
          a = b;
        }
      }
    }
    const paths = { inland: new Path2D(), coast: new Path2D() };
    polygons.forEach((polygon, index) => {
      const part = detailed ? { inland: new Path2D(), coast: new Path2D() } : paths;
      for (const ring of polygon) {
        let a = ring[ring.length - 1];
        let previous;
        for (const b of ring) {
          const [x, y] = a;
          const [u, v] = b;
          const key = keyOf(a, b);
          a = b;
          if (x === u && y === v) continue;
          const kind = edges.get(key);
          edges.delete(key);
          if (!kind || (x === u && Math.abs(x) === 180) || (y === -90 && v === -90)) {
            previous = undefined;
            continue;
          }
          if (previous !== kind) part[kind].moveTo((x + 180) * 4, projectLatitude(y));
          part[kind].lineTo((u + 180) * 4, projectLatitude(v));
          previous = kind;
        }
      }
      if (detailed) {
        detailedPolygons[index].outlines = part;
        paths.inland.addPath(part.inland);
        paths.coast.addPath(part.coast);
      }
    });
    outlineCache.set(boundaries, paths);
    return paths;
  }

  // Supersample only the strokes. The existing camera transform includes
  // device density, panning and the offset of this wrapped world copy.
  let borderBuffer;
  function paintBorders(ctx, paint) {
    if (pixelRatio >= 2) return paint(ctx);
    const { width, height } = ctx.canvas;
    borderBuffer ??= document.createElement('canvas').getContext('2d');
    const layer = borderBuffer.canvas;
    if (layer.width !== width * 2) layer.width = width * 2;
    if (layer.height !== height * 2) layer.height = height * 2;
    borderBuffer.resetTransform();
    borderBuffer.clearRect(0, 0, layer.width, layer.height);
    const { a, b, c, d, e, f } = ctx.getTransform();
    borderBuffer.setTransform(2 * a, 2 * b, 2 * c, 2 * d, 2 * e, 2 * f);
    paint(borderBuffer);
    ctx.save();
    ctx.resetTransform();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(layer, 0, 0, width, height);
    ctx.restore();
  }

  // Keep the expensive land, snow mask and border strokes separate from
  // moving trails, pins and events. Only gestures use raster levels of detail.
  let preview;
  let settleTimer;
  function moveCamera() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      scheduleDraw();
    }, 100);
    scheduleDraw();
  }

  function buildPreview(entry) {
    if (entry !== preview || entry.levels.length || document.hidden) return;
    const { boundaries, outlines, fillLand, solar } = entry;
    // Cache ice below wind and current trails, separately from the border overlay.
    // Limit this world-view canvas to 12 MiB even on high-density screens.
    if (entry.ice && boundaries) {
      const ice = document.createElement('canvas');
      ice.width = Math.min(2048, Math.ceil(worldWidth * entry.fit * entry.dpr));
      ice.height = Math.round(ice.width * worldHeight / worldWidth);
      const target = ice.getContext('2d');
      if (target) {
        target.scale(ice.width / worldWidth, ice.height / worldHeight);
        paintSurface(target, entry.ice, entry.fit, fillLand ? null : boundaries);
        entry.iceImage = ice;
      }
    }
    // Bound the pyramid to about 26 MiB for one mode, independent of DPR.
    for (const size of [3072, 1536, 768]) {
      const image = document.createElement('canvas');
      image.width = size;
      image.height = Math.round(size * worldHeight / worldWidth);
      const target = image.getContext('2d');
      if (!target) return;
      if (entry.levels.length) {
        target.drawImage(entry.levels.at(-1), 0, 0, size, image.height);
      } else {
        const factor = size / worldWidth;
        target.scale(factor, image.height / worldHeight);
        drawOverlays(target, factor, boundaries, fillLand, solar, outlines, true);
      }
      entry.levels.push(image);
    }
  }

  function interactionLayer(boundaries, outlines, fillLand, solar, factor) {
    const snow = activeSurface(snowLayer) && snowLayer.grid;
    const ice = activeSurface(iceLayer) && iceLayer.grid;
    if (!preview || preview.ice !== ice || preview.dpr !== pixelRatio ||
        preview.boundaries !== boundaries || preview.fillLand !== fillLand ||
        preview.solar !== solar || preview.snow !== snow || preview.fit !== fitZoom()) {
      preview = { boundaries, outlines, fillLand, solar, snow, ice, dpr: pixelRatio, fit: fitZoom(), levels: [] };
      const entry = preview;
      if (window.requestIdleCallback) requestIdleCallback(() => buildPreview(entry));
      else setTimeout(() => buildPreview(entry), 150);
    }
    if (!settleTimer) return;
    if (!preview.levels.length) buildPreview(preview);
    const [large, medium, small] = preview.levels;
    const pixels = worldWidth * factor * pixelRatio;
    return pixels <= 768 ? small : pixels <= 1536 ? medium : large;
  }

  function draw() {
    redrawPending = false;
    const { left, top, factor } = mapCamera();
    const right = left + width() / factor;
    const first = Math.floor(left / worldWidth) * worldWidth;
    const ocean = isOcean();
    const solar = activeSurface(solarLayer) && solarLayer.grid;
    // Keep temperature-map borders above moving wind trails.
    const foreground = ocean || (!solar && windToggle.getAttribute('aria-pressed') === 'true');
    landCanvas.hidden = !foreground;
    prepareLayer(ctx, left, top, right, factor);
    ctx.fillStyle = '#152831';
    ctx.fillRect(left - 1, 0, right - left + 2, worldHeight);

    if (snapshot) {
      // The atmosphere raster includes a shared sample at the date line.
      for (let x = first; x < right; x += worldWidth) {
        ctx.drawImage(snapshot.image, x - (ocean ? 0 : 0.5), 0, snapshot.image.width, worldHeight);
      }
    }

    const overlay = foreground ? landCtx : ctx;
    const boundaries = detailedBoundaries ?? fallbackBoundaries;
    const outlines = boundaries && mapOutlines(boundaries);
    const image = interactionLayer(boundaries, outlines, ocean || !snapshot, solar, factor);
    // Keep full-resolution strokes at high zoom and whenever the camera settles.
    paintSurfaces(first, right, factor, image && factor <= preview.fit * 2 && preview.iceImage);
    if (foreground) prepareLayer(overlay, left, top, right, factor);
    for (let x = first; x < right; x += worldWidth) {
      overlay.save();
      overlay.translate(x, 0);
      if (image) {
        overlay.drawImage(image, 0, 0, worldWidth, worldHeight);
      } else {
        const visible = detailedPolygons && right - left < worldWidth / 2
          ? visibleDetailedBoundaries(left - x, top, right - x, top + height() / factor)
          : { path: boundaries, outlines };
        drawOverlays(overlay, factor, visible.path, ocean || !snapshot, solar, visible.outlines);
      }
      overlay.restore();
    }
    if (showPlaces) drawPlaces(overlay, left, top, factor);
    if (!measuring && location?.pinned) {
      for (let x = first; x < right; x += worldWidth) {
        overlay.save();
        overlay.translate(x, 0);
        drawPin(overlay, factor);
        overlay.restore();
      }
    }
    if (!ocean) naturalEvents?.draw(overlay, left, right, top, factor);
    drawRoute(overlay, first, right, factor);
    if (foreground) overlay.restore();
    ctx.restore();
  }

  const locationsButton = document.querySelector('#locations');
  let places;
  let showPlaces = false;
  locationsButton.onclick = async () => {
    tooltip.hidden = true;
    if (!places) {
      locationsButton.disabled = true;
      locationsButton.title = 'Loading locations…';
      try {
        const rows = await loadScriptValue('assets/places.js', 'budostackPlaces');
        places = rows.map(([rank, lon, lat, name]) => ({
          rank, name, x: (lon + 180) * 4, y: projectLatitude(lat),
        }));
      } catch {
        locationsButton.title = 'Locations unavailable. Click to retry';
        record('Location labels unavailable', 'WARN');
        return;
      } finally {
        locationsButton.disabled = false;
      }
    }
    showPlaces = !showPlaces;
    locationsButton.setAttribute('aria-pressed', String(showPlaces));
    locationsButton.title = showPlaces ? 'Hide cities and towns' : 'Show cities and towns';
    if (!showPlaces) {
      labelCache.clear();
      placeLayout = undefined;
    }
    scheduleDraw();
  };

  // Keep only visible labels and a small margin of recently used sprites.
  const labelCache = new Map();
  const labelFont = '600 11px system-ui, sans-serif';
  function placeLabel(place, flip) {
    const key = flip ? place.name + ':left' : place.name + ':right';
    let image = labelCache.get(key);
    if (image) return image;
    image = document.createElement('canvas');
    image.width = Math.ceil(place.width * pixelRatio);
    image.height = Math.ceil(20 * pixelRatio);
    const pen = image.getContext('2d');
    pen.scale(pixelRatio, pixelRatio);
    pen.font = labelFont;
    pen.lineJoin = 'round';
    pen.strokeStyle = '#09151ee6';
    pen.fillStyle = '#fff';
    pen.beginPath();
    pen.arc(flip ? place.width - 4 : 4, 10, 2, 0, Math.PI * 2);
    pen.lineWidth = 2;
    pen.stroke();
    pen.fill();
    pen.lineWidth = 3;
    pen.strokeText(place.name, flip ? 4 : 10, 14);
    pen.fillText(place.name, flip ? 4 : 10, 14);
    if (labelCache.size >= 256) labelCache.delete(labelCache.keys().next().value);
    labelCache.set(key, image);
    return image;
  }

  // Resolve collisions in world coordinates. Pan position must never decide
  // which town wins, even across the date line or a buffer refresh.
  let placeLayout;
  function layoutPlaces(target, factor, maxRank) {
    const span = worldWidth * factor;
    const close = maxRank === 10;
    const rowHeight = close ? 21 : 29;
    const gap = close ? 4 : 14;
    const rows = new Map();
    const labels = [];
    target.save();
    target.font = labelFont;
    for (const place of places) {
      if (place.rank > maxRank) break;
      const y = place.y * factor;
      const row = Math.floor(y / rowHeight);
      place.width ??= Math.ceil(target.measureText(place.name).width) + 14;
      for (const flip of close ? [false, true] : [false]) {
        const offset = flip ? 4 - place.width : -4;
        const x = place.x * factor + offset + place.width / 2;
        const overlaps = other => {
          const dx = mod(x - other.x, span);
          return Math.abs(y - other.y) < rowHeight &&
            Math.min(dx, span - dx) < (place.width + other.width) / 2 + gap;
        };
        if (rows.get(row - 1)?.some(overlaps) || rows.get(row)?.some(overlaps) ||
            rows.get(row + 1)?.some(overlaps)) continue;
        if (!rows.has(row)) rows.set(row, []);
        rows.get(row).push({ x, y, width: place.width });
        labels.push({ place, flip, offset });
        break;
      }
    }
    target.restore();
    return { factor, maxRank, labels };
  }

  function drawPlaces(target, left, top, factor) {
    const w = width(), h = height(), span = worldWidth * factor;
    if (!w || !h || !span) return;
    const level = factor / fitZoom();
    const maxRank = level < 1.5 ? 1 : level < 3 ? 2 : level < 6 ? 4 : level < 10 ? 6 : 10;
    // Lay out at the lower end of each zoom band to avoid rebuilding on every pinch frame.
    const spacing = 2 ** (Math.floor(Math.log2(factor) * 4) / 4);
    if (placeLayout?.factor !== spacing || placeLayout.maxRank !== maxRank) {
      placeLayout = layoutPlaces(target, spacing, maxRank);
    }
    const x = left * factor, y = top * factor;
    const buffer = placeLayout.buffer;
    if (!buffer || buffer.factor !== factor || buffer.w !== w || buffer.h !== h ||
        Math.abs(x - buffer.x) > w / 2 || Math.abs(y - buffer.y) > h / 2) {
      // Include half a viewport beyond each edge, including partial names and wrapped copies.
      const items = [];
      for (const { place, flip, offset } of placeLayout.labels) {
        const py = place.y * factor - 10;
        if (py + 20 < y - h / 2 || py > y + 1.5 * h) continue;
        const start = x - w / 2 - place.width;
        const first = start + mod(place.x * factor + offset - start, span);
        for (let px = first; px <= x + 1.5 * w; px += span) {
          items.push({ place, flip, px, py });
        }
      }
      placeLayout.buffer = { x, y, w, h, factor, items };
    }
    target.save();
    target.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    for (const { place, flip, px, py } of placeLayout.buffer.items) {
      const dx = Math.round(px - x), dy = Math.round(py - y);
      if (dx >= w || dx + place.width <= 0 || dy >= h || dy + 20 <= 0) continue;
      target.drawImage(placeLabel(place, flip), dx, dy, place.width, 20);
    }
    target.restore();
  }

  function drawOverlays(ctx, factor, boundaries, fillLand, coast, outlines, previewPass = false) {
    if (fillLand && boundaries) {
      ctx.fillStyle = '#263f48';
      ctx.fill(boundaries, 'evenodd');
    }
    if (boundaries && activeSurface(snowLayer) && snowLayer.grid) {
      const { image, edge } = snowLayer.grid;
      ctx.save();
      ctx.clip(boundaries, 'evenodd');
      ctx.drawImage(image, -0.5, 0, image.width, worldHeight);
      ctx.strokeStyle = '#123449';
      ctx.lineWidth = 2.7 / factor;
      ctx.stroke(edge);
      ctx.strokeStyle = '#8edfff';
      ctx.lineWidth = 1.35 / factor;
      ctx.stroke(edge);
      ctx.restore();
    }

    ctx.beginPath();
    for (let x = 0; x < worldWidth; x += 120) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, worldHeight);
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      const y = projectLatitude(lat);
      ctx.moveTo(0, y);
      ctx.lineTo(worldWidth, y);
    }
    ctx.lineWidth = 0.7 / factor;
    ctx.strokeStyle = coast ? 'rgba(255,255,255,0.15)' : snapshot ? '#17273438' : '#66828c50';
    ctx.stroke();
    if (boundaries) {
      // A contrasting casing keeps the border readable over both ends of each palette.
      // Measure zoom relative to the whole globe fitting this viewport.
      // Keep phone outlines fine at 1x and grow continuously through 16x.
      const level = clamp(Math.log2(factor / fitZoom()) / Math.log2(baseMaxZoom), 0, 1);
      const base = clamp(worldWidth * fitZoom() / 2400, 0.26, 0.46);
      const borderScale = (base + (1.15 - base) * level) / factor;
      const temperature = !coast && !fillLand;
      const halo = coast ? '#080d18ad' : fillLand ? '#0b1922b3' : '#ffffff55';
      const line = coast ? '#e4eaf0da' : fillLand ? '#c1d5dfad' : '#000000';
      const stroke = target => {
        target.save();
        target.lineJoin = target.lineCap = 'round';
        for (const [color, width] of [[halo, temperature ? 2.8 : 2.45], [line, temperature ? 1.3 : 1.15]]) {
          target.strokeStyle = color;
          target.lineWidth = width * borderScale;
          target.stroke(outlines.inland);
          if (coast) target.lineWidth = (width + 0.25) * borderScale;
          target.stroke(outlines.coast);
        }
        target.restore();
      };
      if (previewPass) stroke(ctx);
      else paintBorders(ctx, stroke);
    }
  }

  const measureButton = document.querySelector('#measure');
  const distanceTip = document.querySelector('#tip-distance');
  const waypoints = [];
  let measuring = false;
  measureButton.disabled = !globalThis.geodesic;
  measureButton.onclick = () => {
    measuring = !measuring;
    measureButton.setAttribute('aria-pressed', String(measuring));
    measureButton.title = measuring ? 'Stop measuring and clear route' : 'Measure distance';
    distanceTip.hidden = !measuring;
    tooltip.hidden = true;
    if (location) location.pinned = false;
    waypoints.length = 0;
    distanceTip.querySelector('dd').textContent = '0.000 km';
    scheduleDraw();
  };

  // Cache each incoming geodesic in world coordinates, independent of the camera.
  function routeLeg(a, b) {
    const geo = globalThis.geodesic.Geodesic;
    const line = geo.WGS84.InverseLine(a.lat, a.lon, b.lat, b.lon);
    const path = new Path2D();
    path.moveTo(a.x, a.y);
    const steps = Math.max(1, Math.ceil(line.s13 / 40000));
    for (let i = 1; i <= steps; i++) {
      const { lat2, lon2 } = line.Position(line.s13 * i / steps, geo.STANDARD | geo.LONG_UNROLL);
      path.lineTo((lon2 + 180) * 4, projectLatitude(lat2));
    }
    return { path, meters: line.s13 };
  }

  function editRoute(point, radius) {
    const world = worldPoint(point);
    if (world.y < 0 || world.y > worldHeight) return;
    const x = mod(world.x, worldWidth);
    const y = world.y;
    let index = -1;
    let nearest = radius / zoom();
    waypoints.forEach((p, i) => {
      const dx = Math.abs(p.x - x);
      const d = Math.hypot(Math.min(dx, worldWidth - dx), p.y - y);
      if (d <= nearest) {
        nearest = d;
        index = i;
      }
    });
    if (index < 0) {
      index = waypoints.length;
      waypoints.push({ x, y, lat: clamp(unprojectLatitude(y), -90, 90), lon: x / 4 - 180 });
    } else {
      waypoints.splice(index, 1);
    }
    // Only the new point or the successor of a removed point needs a new leg.
    const next = waypoints[index];
    if (next) next.leg = index ? routeLeg(waypoints[index - 1], next) : null;
    const meters = waypoints.reduce((sum, p) => sum + (p.leg?.meters ?? 0), 0);
    distanceTip.querySelector('dd').textContent = (meters / 1000).toFixed(3) + ' km';
    inspect(point, true);
  }

  function drawRoute(ctx, first, right, factor) {
    if (!waypoints.length) return;
    ctx.save();
    ctx.lineJoin = ctx.lineCap = 'round';
    // Unrolled geodesics may enter the view from either adjacent world copy.
    for (let x = first - worldWidth; x < right + worldWidth; x += worldWidth) {
      ctx.save();
      ctx.translate(x, 0);
      for (const [color, size] of [['#10191f', 5], ['#ffda67', 2.5]]) {
        ctx.strokeStyle = color;
        ctx.lineWidth = size / factor;
        for (const p of waypoints) if (p.leg) ctx.stroke(p.leg.path);
      }
      ctx.fillStyle = '#ffda67';
      ctx.strokeStyle = '#10191f';
      ctx.lineWidth = 2 / factor;
      for (const p of waypoints) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5 / factor, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  function drawPin(ctx, factor) {
    if (location?.pinned) {
      ctx.beginPath();
      const { x, y } = inspectionCell();
      ctx.arc(x, projectLatitude(90 - y / 4), 4 / factor, 0, 2 * Math.PI);
      ctx.fillStyle = '#111f27';
      ctx.fill();
      ctx.lineWidth = 1.6 / factor;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
    }
  }

  function scheduleDraw() {
    if (!redrawPending) {
      redrawPending = true;
      requestAnimationFrame(draw);
    }
  }

  function changeZoom(factor, point = { x: width() / 2, y: height() / 2 }, anchor = worldPoint(point)) {
    scale = clamp((zoom() / fitZoom()) * factor, 1, maxZoom());
    center.x = anchor.x - (point.x - width() / 2) / zoom();
    center.y = anchor.y - (point.y - height() / 2) / zoom();
    constrain();
    tooltip.hidden = true;
    moveCamera();
  }

  function reset() {
    scale = undefined;
    // Return to Greenwich in the nearest wrapped copy of the world.
    center.x = (Math.round(center.x / worldWidth - 0.5) + 0.5) * worldWidth;
    center.y = pole;
    tooltip.hidden = true;
    scheduleDraw();
  }

  const midpoint = ([a, b]) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const distance = ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y);
  function inspect(point, pinned = false) {
    const world = worldPoint(point);
    if (world.y < 0 || world.y > worldHeight) {
      tooltip.hidden = true;
      return;
    }
    const redrawPin = pinned || location?.pinned;
    location = { world, pinned };
    updateInspection();
    tooltip.hidden = false;
    positionTooltip(point);
    if (redrawPin) scheduleDraw();
  }

  function positionTooltip(point) {
    if (!location || tooltip.hidden) return;
    if (!point) {
      const { left, top, factor } = mapCamera();
      const dx = mod(location.world.x - center.x + worldWidth / 2, worldWidth) - worldWidth / 2;
      point = { x: (center.x + dx - left) * factor, y: (location.world.y - top) * factor };
    }
    if (point.x < 0 || point.x > width() || point.y < 0 || point.y > height()) {
      tooltip.hidden = true;
      return;
    }
    tooltip.style.left = `${clamp(point.x + 14, 4, width() - tooltip.offsetWidth - 4)}px`;
    const above = location.pinned && point.y > height() / 2;
    const top = above ? point.y - tooltip.offsetHeight - 14 : point.y + 14;
    tooltip.style.top = `${clamp(top, 4, height() - tooltip.offsetHeight - 4)}px`;
  }

  function inspectionCell(land = oceanLandAt(location.world)) {
    const { x, y } = location.world;
    if (isOcean() && !land) {
      return {
        x: mod(Math.floor(x), worldWidth) + 0.5,
        y: clamp(Math.floor((90 - unprojectLatitude(y)) * 4), 0, gridRows - 2) + 0.5,
      };
    }
    return { x: mod(Math.round(x), worldWidth), y: gridRow(y) };
  }

  function oceanLandAt(point) {
    return isOcean() && landAt(point);
  }

  function landAt({ x, y }) {
    if (!detailedPolygons) return fallbackLandAt({ x, y });
    const column = mod(x, worldWidth);
    landCtx.save();
    landCtx.resetTransform();
    let land = false;
    for (const polygon of detailedPolygons) {
      if (column >= polygon.left && column <= polygon.right && y >= polygon.top && y <= polygon.bottom &&
          landCtx.isPointInPath(polygon.path, column, y, 'evenodd')) land = !land;
    }
    landCtx.restore();
    return land;
  }

  function fallbackLandAt({ x, y }) {
    if (!fallbackBoundaries) return false;
    landCtx.save();
    landCtx.resetTransform();
    const inside = landCtx.isPointInPath(fallbackBoundaries, mod(x, worldWidth), y, 'evenodd');
    landCtx.restore();
    return inside;
  }

  // SST centers lie halfway between four GFS nodes. Ignore masked ice nodes.
  function surfaceAt(values, x, y, ice) {
    if (Number.isInteger(x)) return values[y * worldWidth + x];
    const left = Math.floor(x);
    const right = (left + 1) % worldWidth;
    const top = Math.floor(y) * worldWidth;
    const bottom = top + worldWidth;
    let sum = 0;
    let count = 0;
    for (const index of [top + left, top + right, bottom + left, bottom + right]) {
      if (ice && values[index] === 255) continue;
      sum += values[index];
      count++;
    }
    return count ? sum / count : 255;
  }

  function updateInspection() {
    if (!location) return;
    const land = oceanLandAt(location.world);
    const { x, y } = inspectionCell(land);
    const lon = x / 4 - 180;
    const lat = 90 - y / 4;
    const coord = `${Math.abs(lat).toFixed(2)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? 'W' : 'E'}`;
    const index = Math.floor(y) * worldWidth + Math.floor(x);
    const air = modes.atmosphere.snapshot;
    const samePeriod = air && snapshot && air.valid === snapshot.valid && air.end === snapshot.end;
    const source = land ? (samePeriod ? air : undefined) : snapshot;
    const temperature = source?.temperatures?.[index];
    const tipMode = land ? modes.atmosphere : mode;
    document.querySelector('#tip-temperature-label').textContent = tipMode.temperature;
    document.querySelector('#tip-anomaly-label').textContent = tipMode.legend;
    const anomaly = source?.values[index];
    const temperatureText = temperature === undefined || temperature === missing ? '—' : `${(temperature / 100).toFixed(2)} °C`;
    const anomalyText = anomaly === undefined || anomaly === missing ? '—' : `${anomaly > 0 ? '+' : ''}${(anomaly / 100).toFixed(2)} °C`;
    tipTemperature.textContent = temperatureText;
    tipAnomaly.textContent = anomalyText;
    tipLocation.textContent = coord;
    const tempLabel = isOcean() ? 'SST' : 'Temp';
    let reading = land ? `${coord} · ${modes.atmosphere.temperature} ${temperatureText} · Temperature anomaly ${anomalyText}` :
      isOcean() && temperatureText === '—' ? `${coord} · No SST data` :
      `${coord} · ${tempLabel} ${temperatureText} · Anomaly ${anomalyText}`;

    const surfaceLand = isOcean() ? land : activeSurface(iceLayer) && landAt(location.world);
    const sample = index;
    for (const s of surfaces) {
      if (s === normalLayer) continue;
      const snow = s === snowLayer;
      s.tip.hidden = !activeSurface(s) || !s.grid || (snow ? !surfaceLand : s === iceLayer ? surfaceLand : land);
      if (snow) normalLayer.tip.hidden = s.tip.hidden;
      if (s.tip.hidden) continue;
      const n = surfaceAt(s.grid.values, x, y, s === iceLayer);
      const solar = s.name === 'solar';
      const value = snow ? (n === 65535 ? '—' : (n / 10).toFixed(1) + ' cm') :
        solar ? n.toFixed(1) + ' W/m²' : n === 255 ? '—' : Math.round(n) + '%';
      s.tip.querySelector('dd').textContent = value;
      if (snow) {
        const anomaly = maskReady ? snowDifference(n, normalLayer.grid?.values[sample]) : '—';
        normalLayer.tip.querySelector('dd').textContent = anomaly;
        reading += ' · Snow depth ' + value + ' · Snow anomaly ' + anomaly;
      }
      else reading += (solar ? ' · Solar ' : ' · Ice ') + value;
    }
    const wind = !land ? windAt(x, projectLatitude(lat), {}, true) : undefined;
    tipWind.hidden = !wind;
    if (wind) {
      const bearing = mod(Math.atan2(wind.east, wind.north) / radians, 360);
      const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
      const direction = wind.speed < mode.calm
        ? (wind.meanSpeed < mode.calm ? 'Calm' : 'Variable')
        : `${directions[Math.round(bearing / 45) % 8]} ${Math.round(bearing) % 360}°`;
      const speed = `${wind.meanSpeed.toFixed(isOcean() ? 2 : 1)} m/s`;
      tipWindSpeed.textContent = speed;
      tipWindDirection.textContent = direction;
      reading += ` · ${mode.layer} ${speed} · ${direction}`;
    }
    // Keep each measurement with its unit when the footer wraps.
    output.value = reading.replace(/(\d) (?=°C|cm|W\/m²|m\/s)/g, '$1\u00a0');
    positionTooltip();
  }

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || points.size >= 2) return;
    // A second contact means pinch, even when neither finger moves.
    dragged = points.size > 0;
    if (dragged) tooltip.hidden = true;
    points.set(event.pointerId, screenPoint(event));
    canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener('pointermove', event => {
    const point = screenPoint(event);
    if (!points.has(event.pointerId)) {
      if (!points.size && event.pointerType !== 'touch') inspect(point);
      return;
    }
    const previous = points.get(event.pointerId);
    // Keep the original point until the gesture crosses the drag threshold.
    if (!dragged && event.pointerType === 'touch' && withinTap(previous, point)) return;
    const before = [...points.values()];
    points.set(event.pointerId, point);
    const dx = point.x - previous.x;
    const dy = point.y - previous.y;
    if (dx || dy) dragged = true;
    if (points.size === 2) {
      const after = [...points.values()];
      changeZoom(distance(after) / Math.max(1, distance(before)), midpoint(after), worldPoint(midpoint(before)));
    } else if (dragged) {
      canvas.classList.add('dragging');
      tooltip.hidden = true;
      center.x -= dx / zoom();
      center.y -= dy / zoom();
      constrain();
      moveCamera();
    }
  });

  let naturalEvents;
  try {
    naturalEvents = globalThis.createNaturalEvents?.({ record, scheduleDraw, projectLatitude, worldWidth, utc });
  } catch {
    record('NASA EONET overlay unavailable', 'FAIL');
  }

  function inspectTap(point, touch = false) {
    if (measuring) return editRoute(point, touch ? 16 : 9);
    if (!isOcean() && naturalEvents?.inspect(point)) tooltip.hidden = true;
    else inspect(point, true);
  }

  function finishPointer(event) {
    const start = points.get(event.pointerId);
    if (!points.delete(event.pointerId)) return;
    if (!points.size) {
      if (event.type === 'pointerup' && !dragged) {
        const end = screenPoint(event);
        if (event.pointerType !== 'touch') inspectTap(end);
        else if (withinTap(start, end)) inspectTap(start, true);
      }
      canvas.classList.remove('dragging');
    }
  }
  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);
  canvas.addEventListener('lostpointercapture', finishPointer);
  canvas.addEventListener('pointerleave', event => {
    if (event.pointerType !== 'touch') tooltip.hidden = true;
  });
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height() : 1;
    changeZoom(Math.exp(clamp(-event.deltaY * multiplier * 0.002, -1, 1)), screenPoint(event));
  }, { passive: false });

  canvas.addEventListener('keydown', event => {
    const step = 65 / zoom();
    switch (event.key) {
      case 'ArrowLeft': center.x -= step; break;
      case 'ArrowRight': center.x += step; break;
      case 'ArrowUp': center.y -= step; break;
      case 'ArrowDown': center.y += step; break;
      case '+':
      case '=': changeZoom(1.5); break;
      case '-': changeZoom(1 / 1.5); break;
      case 'Home': reset(); break;
      case 'Enter': {
        const point = { x: width() / 2, y: height() / 2 };
        if (measuring) editRoute(point, 9);
        else inspect(point, true);
        break;
      }
      default: return;
    }
    event.preventDefault();
    if (event.key !== 'Enter') tooltip.hidden = true;
    constrain();
    if (event.key.startsWith('Arrow')) moveCamera();
    else scheduleDraw();
  });

  document.querySelector('#zoom-in').onclick = () => changeZoom(1.5);
  document.querySelector('#zoom-out').onclick = () => changeZoom(1 / 1.5);
  document.querySelector('#reset').onclick = reset;

  new ResizeObserver(() => {
    if (!view.clientWidth) return;
    labelCache.clear();
    pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(view.clientWidth * pixelRatio);
    canvas.height = Math.round(view.clientHeight * pixelRatio);
    landCanvas.width = canvas.width;
    landCanvas.height = canvas.height;
    constrain();
    positionTooltip();
    windOverlay?.resize(width(), height(), pixelRatio);
    scheduleDraw();
  }).observe(view);

  function makeBoundaries(polygons) {
    if (!polygons) return;
    const boundaries = new Path2D();
    for (const polygon of polygons) addPolygon(boundaries, polygon);
    return boundaries;
  }

  function addPolygon(path, rings, bounds) {
    for (const ring of rings) {
      ring.forEach(([lon, lat], index) => {
        const x = (lon + 180) * 4;
        const y = projectLatitude(lat);
        path[index ? 'lineTo' : 'moveTo'](x, y);
        if (bounds) {
          bounds.left = Math.min(bounds.left, x);
          bounds.right = Math.max(bounds.right, x);
          bounds.top = Math.min(bounds.top, y);
          bounds.bottom = Math.max(bounds.bottom, y);
        }
      });
      path.closePath();
    }
  }

  function visibleDetailedBoundaries(left, top, right, bottom) {
    const path = new Path2D();
    const outlines = { inland: new Path2D(), coast: new Path2D() };
    for (const polygon of detailedPolygons) {
      if (polygon.right >= left && polygon.left <= right && polygon.bottom >= top && polygon.top <= bottom) {
        path.addPath(polygon.path);
        outlines.inland.addPath(polygon.outlines.inland);
        outlines.coast.addPath(polygon.outlines.coast);
      }
    }
    return { path, outlines };
  }

  let boundaryRetry;
  let boundaryFailures = 0;
  async function loadDetailedBoundaries() {
    if (detailedBoundaries || loadingDetailedBoundaries) return;
    clearTimeout(boundaryRetry);
    loadingDetailedBoundaries = true;
    try {
      const polygons = await loadScriptValue('assets/ocean-world.js', 'budostackOceanWorld');
      if (!Array.isArray(polygons) || !polygons.length) throw Error('Empty boundaries');
      const combined = new Path2D();
      const indexed = polygons.map(rings => {
        const polygon = { path: new Path2D(), left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
        addPolygon(polygon.path, rings, polygon);
        combined.addPath(polygon.path);
        return polygon;
      });
      detailedRings = polygons;
      detailedBoundaries = combined;
      detailedPolygons = indexed;
      record(boundaryFailures ? 'Detailed boundaries restored' : 'Detailed boundaries loaded');
      boundaryFailures = 0;
      atmosphereSea = undefined;
      updateInspection();
      scheduleDraw();
    } catch (error) {
      console.error(error);
    } finally {
      if (!detailedBoundaries) {
        record(fallbackBoundaries ? 'Simplified boundaries in use · retry scheduled' :
          'Detailed boundaries unavailable · retry scheduled', fallbackBoundaries ? 'WARN' : 'FAIL');
        boundaryRetry = setTimeout(() => {
          loadDetailedBoundaries();
        }, Math.min(300000, 15000 * 2 ** boundaryFailures++));
      }
      loadingDetailedBoundaries = false;
    }
  }

  const colorStops = ['#2454b0', '#298aa5', '#287754', '#aa7a36', '#ad344d'];
  const colors = colorStops.map(hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)));
  document.querySelector('.scale').style.backgroundImage = `linear-gradient(90deg, ${colorStops.join(', ')})`;
  function paint(values, layerMode) {
    const ocean = layerMode === modes.ocean;
    const limit = layerMode.limit * 100;
    const image = document.createElement('canvas');
    image.width = worldWidth + (ocean ? 0 : 1);
    image.height = Math.ceil(worldHeight);
    const painter = image.getContext('2d');
    const pixels = painter.createImageData(image.width, image.height);
    for (let y = 0; y < image.height; y++) {
      const projectedY = (y + 0.5) * worldHeight / image.height;
      const row = ocean ? Math.floor((90 - unprojectLatitude(projectedY)) * 4) : gridRow(projectedY);
      const source = row * worldWidth;
      const target = y * image.width * 4;
      for (let x = 0; x < image.width; x++) {
        const value = values[source + x % worldWidth];
        if (value === missing) continue;
        const position = (clamp(value, -limit, limit) + limit) / (limit / 2);
        const start = Math.min(3, Math.floor(position));
        const mix = position - start;
        const pixel = target + x * 4;
        for (let channel = 0; channel < 3; channel++) {
          pixels.data[pixel + channel] = colors[start][channel] * (1 - mix) + colors[start + 1][channel] * mix;
        }
        pixels.data[pixel + 3] = 255;
      }
    }
    painter.putImageData(pixels, 0, 0);
    return image;
  }

  async function readSnapshot(payload, layerMode) {
    const compressed = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const data = await new Response(stream).arrayBuffer();
    const bytes = new Uint8Array(data);
    const end = bytes.indexOf(10);
    if (end < 0 || end > 512) throw new Error('Invalid snapshot header');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)));
    const ocean = layerMode === modes.ocean;
    const rows = gridRows - Number(ocean);
    const count = worldWidth * rows;
    if (header.version !== (ocean ? 6 : 5) || header.width !== worldWidth || header.height !== rows ||
        header.hours !== 24 || Date.parse(header.end) - Date.parse(header.valid) !== 86400000 ||
        !header.valid.endsWith('T00:00:00Z') || !(Date.parse(header.updatedAt) >= Date.parse(header.end)) ||
        bytes.length !== end + 1 + count * 10) throw new Error('Invalid daily data');
    return { header, grid: new DataView(data, end + 1), count };
  }

  const stamp = date => `${date.slice(0, 10)} ${date.slice(11, 16)} UTC`;
  function displayTime(element, value, format = stamp) {
    if (value) element.dateTime = value;
    else element.removeAttribute('datetime');
    element.textContent = value ? format(value) : '—';
  }

  function updateSchedule() {
    const now = new Date();
    const element = document.querySelector('#next-update');
    if (!snapshot) return displayTime(element, null);
    const hour = 3600000;
    const earliest = Math.max(now.getTime() + 1,
      Date.parse(snapshot.updatedAt) + hour,
      Date.parse(snapshot.valid) + 48 * hour);
    // UTC cron slots at :07, :22, :37 and :52.
    const offset = 7 * 60000;
    const interval = 15 * 60000;
    const next = offset + Math.ceil((earliest - offset) / interval) * interval;
    displayTime(element, new Date(next).toISOString());
  }

  function updateStatus() {
    updateSchedule();
    const fresh = snapshot && !needsRefresh(mode) && Date.now() - Date.parse(snapshot.valid) < 66 * 3600000;
    status.dataset.live = Boolean(fresh && !checkFailed);
    statusText.textContent = fresh && checkFailed ? 'Publication check failed' :
      fresh ? (snapshot.sstSource === 'RTOFS' ? 'Daily mean · Provisional model' : isOcean() && snapshot.preliminary ? 'Daily mean · Preliminary SST' : 'Daily mean') :
      snapshot ? 'Showing previous daily map' : mode.refreshing ? 'Loading daily map' : 'Daily data unavailable';
  }

  function loadScriptValue(path, key) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = path;
      script.onload = () => {
        resolve(globalThis[key]);
        delete globalThis[key];
        script.remove();
      };
      script.onerror = () => {
        script.remove();
        reject(new Error(`Could not load ${path}`));
      };
      document.head.append(script);
    });
  }

  async function fetchSnapshot(layerMode, retry = false) {
    const path = `data/${layerMode.file}.js` + (generation && window.location.protocol !== 'file:' ? `?v=${encodeURIComponent(generation)}` : '');
    if (window.location.protocol === 'file:' && layerMode === modes.ocean) {
      return loadScriptValue(path, layerMode.global);
    }
    const url = retry ? `data/${layerMode.file}.js?retry=${Date.now()}` : path;
    const response = await fetch(url, { cache: retry ? 'no-store' : 'no-cache', signal: AbortSignal.timeout(45000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const script = await response.text();
    const match = /^globalThis\.([A-Za-z]+) = '([A-Za-z0-9+/=]+)';\s*$/.exec(script);
    if (match?.[1] !== layerMode.global) throw new Error('Invalid snapshot data file');
    return match[2];
  }

  function globalMean(values, ocean) {
    // Equal longitude spans. GFS includes half-height cells at the poles.
    let weighted = 0;
    let area = 0;
    for (let row = 0; row < values.length / worldWidth; row++) {
      const latitude = 90 - (row + (ocean ? 0.5 : 0)) * 0.25;
      const north = Math.min(90, latitude + 0.125);
      const south = Math.max(-90, latitude - 0.125);
      const weight = Math.sin(north * radians) - Math.sin(south * radians);
      let sum = 0;
      let count = 0;
      for (let i = row * worldWidth; i < (row + 1) * worldWidth; i++) {
        if (values[i] === missing) continue;
        sum += values[i];
        count++;
      }
      weighted += sum * weight;
      area += count * weight;
    }
    return area ? weighted / (100 * area) : null;
  }

  function showSnapshot() {
    snapshot = mode.snapshot;
    if (isOcean() && snapshot && needsRefresh(modes.atmosphere)) refresh(modes.atmosphere);
    syncSurfaces();
    naturalEvents?.update(isOcean(), modes.atmosphere.snapshot);
    document.querySelector('#map-source').textContent = snapshot?.sstSource === 'RTOFS'
      ? 'NOAA RTOFS · Model estimate' : mode.source;
    const mean = snapshot?.globalMean;
    const label = document.querySelector('#global-mean');
    label.textContent = mean == null ? '—' :
      `${mean >= 0.005 ? '+' : mean <= -0.005 ? '−' : ''}${Math.abs(mean).toFixed(2)} °C`;
    label.title = isOcean() ? 'Area-weighted daily SST anomaly over valid ocean cells' :
      'Area-weighted daily air temperature anomaly over land and ocean';
    const periodStamp = value => utc(value).slice(0, 16);
    displayTime(periodStart, snapshot?.valid, periodStamp);
    displayTime(periodEnd, snapshot?.end, periodStamp);
    displayTime(document.querySelector('#last-update'), snapshot?.retrievedAt);
    windOverlay?.refreshField();
    updateWindOverlay();
    scheduleDraw();
    updateStatus();
  }

  // Target publication and last usable snapshots are independent.
  let generation;
  let checkFailed = false;
  let reportedQuality;
  function needsRefresh(layer) {
    return !layer.snapshot || layer.failed ||
      Date.parse(layer.snapshot.updatedAt) < Date.parse(generation);
  }
  async function refresh(layerMode = mode, initialPayload) {
    if (layerMode.refreshing) return;
    const label = layerMode === modes.ocean ? 'Ocean' : 'Atmosphere';
    layerMode.refreshing = true;
    if (layerMode === mode && !snapshot) showSnapshot();
    try {
      let data;
      try {
        data = await readSnapshot(initialPayload ?? await fetchSnapshot(layerMode), layerMode);
        if (generation && Date.parse(data.header.updatedAt) < Date.parse(generation)) {
          throw new Error('Older cached map');
        }
      } catch (error) {
        if (window.location.protocol === 'file:') throw error;
        record(label + ' initial load failed · ' + failureDetail(error) + ' · Retrying', 'FAIL');
        data = await readSnapshot(await fetchSnapshot(layerMode, true), layerMode);
      }
      const { header, grid, count } = data;
      // A newer layer can arrive before the manifest poll. Never pin a tab to the older build.
      if (generation && Date.parse(header.updatedAt) < Date.parse(generation)) {
        throw new Error('Daily map still propagating');
      }
      if (layerMode !== mode && generation !== header.updatedAt) return;
      const previous = layerMode.snapshot;
      if (!previous || previous.updatedAt !== header.updatedAt) {
        function decode(layer) {
          const field = new Int16Array(count);
          for (let i = 0; i < count; i++) {
            const value = grid.getInt16((count * layer + i) * 2, true);
            field[i] = i % worldWidth !== 0 ? field[i - 1] + value : value;
          }
          return field;
        }
        const values = decode(0);
        layerMode.snapshot = { ...header, values, globalMean: globalMean(values, layerMode === modes.ocean), temperatures: decode(1), east: decode(2),
          north: decode(3), speeds: decode(4), image: paint(values, layerMode) };
      }
      generation = header.updatedAt;
      record(label + ' map loaded and validated for ' + header.valid.slice(0, 10));
      layerMode.failed = false;
    } catch (error) {
      console.error(error);
      record(label + ' map load or validation failed · ' + failureDetail(error) +
          (layerMode.snapshot ? ' · Retained ' + layerMode.snapshot.valid.slice(0, 10) : ' · No saved map'), 'FAIL');
      layerMode.failed = true;
    } finally {
      layerMode.refreshing = false;
      if (layerMode === mode) {
        if (snapshot !== mode.snapshot || !snapshot) showSnapshot();
        else updateStatus();
      } else if (isOcean() && location) {
        updateInspection();
      }
    }
  }

  for (const button of modeButtons) {
    button.onclick = () => {
      const logs = button.value === 'logs';
      document.querySelector('main').classList.toggle('show-logs', logs);
      activity.hidden = !logs;
      if (logs) {
        for (const option of modeButtons) option.setAttribute('aria-pressed', option === button);
        document.querySelector('#map-title').textContent = 'Update history';
        document.querySelector('#map-description').textContent = 'Shared map updates and checks from this browser tab.';
        windOverlay?.setEnabled(false);
        loadActivity();
        renderActivity();
        return;
      }
      mode = modes[button.value];
      record((isOcean() ? 'Ocean' : 'Atmosphere') + ' view selected');
      const ocean = isOcean();
      for (const option of modeButtons) option.setAttribute('aria-pressed', option === button);
      document.querySelector('#map-title').textContent = mode.title;
      document.querySelector('#map-description').textContent = mode.description;
      document.querySelector('#map-source').textContent = mode.source;
      document.querySelector('#flow-label').textContent = ocean ? 'CURRENTS' : 'WIND';
      document.querySelector('#tip-temperature-label').textContent = mode.temperature;
      document.querySelector('#tip-speed-label').textContent = `Mean ${mode.layer.toLowerCase()} speed`;
      document.querySelector('#tip-direction-label').textContent = `${mode.layer} toward`;
      document.querySelector('#legend-label').textContent = mode.legend;
      document.querySelector('#atmosphere-method').hidden = ocean;
      document.querySelector('#ocean-method').hidden = !ocean;
      canvas.setAttribute('aria-label', ocean ? 'World sea surface temperature anomaly map' : 'World temperature anomaly map');
      windToggle.setAttribute('aria-label', ocean ? 'Surface currents overlay' : 'Wind overlay');
      const ticks = document.querySelector('.ticks');
      ticks.setAttribute('aria-label', `Color scale from minus ${mode.limit} to plus ${mode.limit} degrees Celsius`);
      const half = mode.limit / 2;
      [`−${mode.limit}`, `−${half}`, '0', `+${half}`, `+${mode.limit}`].forEach((label, index) => {
        ticks.children[index].textContent = label;
      });
      tooltip.hidden = true;
      showSnapshot();
      if (needsRefresh(mode)) refresh();
    };
  }

  updateSchedule();
  setInterval(updateSchedule, 10000);
  fallbackBoundaries = makeBoundaries(globalThis.budostackWorld);
  record(fallbackBoundaries ? 'World boundaries loaded' : 'World boundaries unavailable', fallbackBoundaries ? 'OK' : 'FAIL');
  scheduleDraw();
  refresh(modes.atmosphere, globalThis.budostackSnapshot);
  loadDetailedBoundaries();
  delete globalThis.budostackWorld;
  delete globalThis.budostackSnapshot;

  if (window.location.protocol !== 'file:') {
    async function checkPublication() {
      if (!generation) return refresh();
      try {
        const response = await fetch('data/day.json', { cache: 'no-cache', signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error('Publication check failed');
        const latest = await response.json();
        if (!Number.isFinite(Date.parse(latest.updatedAt))) throw Error('Invalid publication date');
        record(Date.parse(latest.updatedAt) > Date.parse(generation) ? 'New publication detected' : 'Publication checked · no newer maps');
        checkFailed = false;
        if (latest.quality && latest.updatedAt !== reportedQuality && latest.updatedAt === generation) {
          reportedQuality = latest.updatedAt;
          for (const key of ['latest', 'ocean']) {
            const item = latest.quality[key];
            if (!item || !Number.isFinite(item.coverage)) continue;
            const label = key === 'latest' ? 'Atmosphere' : 'Ocean';
            record(label + ' · publication checks passed · temperature coverage ' + item.coverage + '%');
            if (item.warning) record(label + ' · ' + item.warning, 'WARN');
          }
        }
        if (Date.parse(latest.updatedAt) > Date.parse(generation)) generation = latest.updatedAt;
      } catch (error) {
        record('Publication check failed · day.json · ' + failureDetail(error), 'FAIL');
        checkFailed = true;
      }
      if (needsRefresh(mode)) refresh();
      if (isOcean() && needsRefresh(modes.atmosphere)) refresh(modes.atmosphere);
      updateStatus();
    }
    setInterval(checkPublication, 60_000);
    setTimeout(checkPublication, 5000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkPublication();
    });
  }
}
