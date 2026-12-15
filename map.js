{
  const canvas = document.querySelector('#map');
  const ctx = canvas.getContext('2d');
  const view = document.querySelector('#viewport');
  const tooltip = document.querySelector('#tooltip');
  const tipTemperature = document.querySelector('#tip-temperature');
  const tipAnomaly = document.querySelector('#tip-anomaly');
  const tipLocation = document.querySelector('#tip-location');
  const output = document.querySelector('#inspection');
  const status = document.querySelector('#status');
  const statusText = document.querySelector('#status-text');
  const validTime = document.querySelector('#valid');
  const cycle = document.querySelector('#cycle');
  const points = new Map();
  const worldWidth = 1440;
  const worldHeight = 720;
  const maxZoom = 16;
  let boundaries;
  let snapshot;
  let location;
  let scale = 1;
  let center = { x: 720, y: 360 };
  let pixelRatio = 1;
  let redrawPending = false;
  let refreshing = false;
  let dragged = false;
  let refreshFailed = false;

  const mod = (value, range) => ((value % range) + range) % range;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const width = () => canvas.width / pixelRatio;
  const height = () => canvas.height / pixelRatio;
  const zoom = () => scale * Math.min(width() / worldWidth, height() / worldHeight);

  function screenPoint(event) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  function worldPoint(point) {
    const factor = zoom();
    return {
      x: center.x + (point.x - width() / 2) / factor,
      y: center.y + (point.y - height() / 2) / factor,
    };
  }

  function constrain() {
    center.x = mod(center.x, worldWidth);
    const half = Math.min(worldHeight / 2, height() / (2 * zoom()));
    center.y = clamp(center.y, half, worldHeight - half);
  }

  function draw() {
    redrawPending = false;
    const factor = zoom();
    const left = center.x - width() / (2 * factor);
    const right = center.x + width() / (2 * factor);
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.clearRect(0, 0, width(), height());
    ctx.translate(width() / 2 - center.x * factor, height() / 2 - center.y * factor);
    ctx.scale(factor, factor);

    for (let tile = Math.floor(left / worldWidth); tile <= Math.floor(right / worldWidth); tile++) {
      ctx.save();
      ctx.translate(tile * worldWidth, 0);
      ctx.beginPath();
      ctx.rect(0, 0, worldWidth, worldHeight);
      ctx.clip();
      ctx.fillStyle = '#152831';
      ctx.fillRect(0, 0, worldWidth, worldHeight);

      if (snapshot) {
        const image = snapshot.image;
        ctx.drawImage(image, -0.5, -0.5);
        ctx.drawImage(image, worldWidth - 0.5, -0.5);
      } else if (boundaries) {
        ctx.fillStyle = '#263f48';
        ctx.fill(boundaries, 'evenodd');
      }

      ctx.beginPath();
      for (let x = 0; x < worldWidth; x += 120) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, worldHeight);
      }
      for (let y = 0; y <= worldHeight; y += 120) {
        ctx.moveTo(0, y);
        ctx.lineTo(worldWidth, y);
      }
      ctx.lineWidth = 0.7 / factor;
      ctx.strokeStyle = snapshot ? '#17273438' : '#66828c50';
      ctx.stroke();
      if (boundaries) {
        ctx.lineWidth = 0.85 / factor;
        ctx.strokeStyle = snapshot ? '#242f3ca0' : '#708f98';
        ctx.stroke(boundaries);
      }
      if (location?.pinned) {
        ctx.beginPath();
        ctx.arc(location.x, location.y, 4 / factor, 0, 2 * Math.PI);
        ctx.fillStyle = '#111f27';
        ctx.fill();
        ctx.lineWidth = 1.6 / factor;
        ctx.strokeStyle = '#fff';
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function scheduleDraw() {
    if (!redrawPending) {
      redrawPending = true;
      requestAnimationFrame(draw);
    }
  }

  function changeZoom(factor, point = { x: width() / 2, y: height() / 2 }, anchor = worldPoint(point)) {
    scale = clamp(scale * factor, 1, maxZoom);
    center.x = anchor.x - (point.x - width() / 2) / zoom();
    center.y = anchor.y - (point.y - height() / 2) / zoom();
    constrain();
    tooltip.hidden = true;
    scheduleDraw();
  }

  function reset() {
    scale = 1;
    center = { x: 720, y: 360 };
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
    location = { x: mod(Math.round(world.x), worldWidth), y: Math.round(world.y), pinned };
    updateInspection();
    tooltip.hidden = false;
    tooltip.style.left = `${clamp(point.x + 14, 4, width() - tooltip.offsetWidth - 4)}px`;
    tooltip.style.top = `${clamp(point.y + 14, 4, height() - tooltip.offsetHeight - 4)}px`;
    scheduleDraw();
  }

  function updateInspection() {
    if (!location) return;
    const lon = location.x / 4 - 180;
    const lat = 90 - location.y / 4;
    const coord = `${Math.abs(lat).toFixed(2)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? 'W' : 'E'}`;
    const index = location.y * worldWidth + location.x;
    const temperature = snapshot?.temperatures?.[index];
    const anomaly = snapshot?.values[index];
    const temperatureText = temperature === undefined ? '—' : `${(temperature / 100).toFixed(2)} °C`;
    const anomalyText = anomaly === undefined ? '—' : `${anomaly > 0 ? '+' : ''}${(anomaly / 100).toFixed(2)} °C`;
    tipTemperature.textContent = temperatureText;
    tipAnomaly.textContent = anomalyText;
    tipLocation.textContent = coord;
    output.value = `${coord} · Temp ${temperatureText} · Anomaly ${anomalyText}`;
  }

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || points.size >= 2) return;
    if (!points.size) dragged = false;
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
      scheduleDraw();
    }
  });

  function finishPointer(event) {
    if (!points.delete(event.pointerId)) return;
    if (!points.size) {
      if (event.type === 'pointerup' && !dragged) inspect(screenPoint(event), true);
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
      case 'Enter': inspect({ x: width() / 2, y: height() / 2 }, true); break;
      default: return;
    }
    event.preventDefault();
    if (event.key !== 'Enter') tooltip.hidden = true;
    constrain();
    scheduleDraw();
  });

  document.querySelector('#zoom-in').onclick = () => changeZoom(1.5);
  document.querySelector('#zoom-out').onclick = () => changeZoom(1 / 1.5);
  document.querySelector('#reset').onclick = reset;

  new ResizeObserver(() => {
    pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(view.clientWidth * pixelRatio);
    canvas.height = Math.round(view.clientHeight * pixelRatio);
    constrain();
    scheduleDraw();
  }).observe(view);

  function loadBoundaries(polygons) {
    if (!polygons) return;
    boundaries = new Path2D();
    for (const polygon of polygons) {
      for (const ring of polygon) {
        ring.forEach(([lon, lat], index) => {
          const method = index ? 'lineTo' : 'moveTo';
          boundaries[method]((lon + 180) * 4, (90 - lat) * 4);
        });
        boundaries.closePath();
      }
    }
    scheduleDraw();
  }

  const colors = [[23, 59, 153], [76, 155, 216], [252, 251, 247], [239, 134, 106], [163, 21, 54]];
  function paint(values, rows) {
    const image = document.createElement('canvas');
    image.width = worldWidth;
    image.height = rows;
    const painter = image.getContext('2d');
    const pixels = painter.createImageData(image.width, image.height);
    for (let i = 0; i < values.length; i++) {
      const position = (clamp(values[i], -1000, 1000) + 1000) / 500;
      const start = Math.min(3, Math.floor(position));
      const mix = position - start;
      for (let channel = 0; channel < 3; channel++) {
        pixels.data[i * 4 + channel] = colors[start][channel] * (1 - mix) + colors[start + 1][channel] * mix;
      }
      pixels.data[i * 4 + 3] = 255;
    }
    painter.putImageData(pixels, 0, 0);
    return image;
  }

  async function readSnapshot(payload) {
    const compressed = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const data = await new Response(stream).arrayBuffer();
    const bytes = new Uint8Array(data);
    const end = bytes.indexOf(10);
    if (end < 0 || end > 512) throw new Error('Invalid snapshot header');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)));
    const count = worldWidth * (worldHeight + 1);
    if (![1, 2].includes(header.version) || header.width !== worldWidth || header.height !== worldHeight + 1 ||
        bytes.length !== end + 1 + count * 2 * header.version || !Number.isFinite(Date.parse(header.valid)) ||
        !Number.isFinite(Date.parse(header.run))) throw new Error('Invalid model data');
    return { header, grid: new DataView(data, end + 1), count };
  }

  const stamp = date => `${date.slice(0, 10)} ${date.slice(11, 16)} UTC`;
  function updateStatus() {
    const age = snapshot ? Date.now() - Date.parse(snapshot.valid) : Infinity;
    const fresh = age < 2 * 60 * 60 * 1000 && !refreshFailed;
    status.dataset.live = fresh;
    statusText.textContent = fresh ? 'Current model estimate' :
      snapshot ? 'Showing last available model' : 'Model data unavailable';
  }

  async function fetchSnapshot() {
    const response = await fetch('data/latest.js', { cache: 'no-cache', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Snapshot unavailable');
    const script = await response.text();
    const match = /^globalThis\.budostackSnapshot = '([A-Za-z0-9+/=]+)';\s*$/.exec(script);
    if (!match) throw new Error('Invalid snapshot data file');
    return match[1];
  }

  async function refresh(initialPayload) {
    if (refreshing) return;
    refreshing = true;
    try {
      const { header, grid, count } = await readSnapshot(initialPayload ?? await fetchSnapshot());
      if (!snapshot || snapshot.valid !== header.valid || snapshot.run !== header.run || snapshot.version !== header.version) {
        const values = Int16Array.from({ length: count }, (_, i) => grid.getInt16(i * 2, true));
        const temperatures = header.version === 2
          ? Int16Array.from({ length: count }, (_, i) => grid.getInt16((count + i) * 2, true))
          : undefined;
        snapshot = { ...header, values, temperatures, image: paint(values, header.height) };
        validTime.dateTime = header.valid;
        validTime.textContent = stamp(header.valid);
        cycle.textContent = `Run ${stamp(header.run)}`;
        updateInspection();
        scheduleDraw();
      }
      refreshFailed = false;
    } catch (error) {
      console.error(error);
      refreshFailed = true;
      if (!snapshot) cycle.textContent = 'Awaiting NOAA data';
    } finally {
      updateStatus();
      refreshing = false;
    }
  }

  loadBoundaries(globalThis.budostackWorld);
  refresh(globalThis.budostackSnapshot);
  delete globalThis.budostackWorld;
  delete globalThis.budostackSnapshot;

  if (window.location.protocol !== 'file:') {
    setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refresh();
    });
  }
}
