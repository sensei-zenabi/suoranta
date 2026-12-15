{
  const canvas = document.querySelector('#map');
  const ctx = canvas.getContext('2d');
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
  let windEnabled = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const output = document.querySelector('#inspection');
  const status = document.querySelector('#status');
  const statusText = document.querySelector('#status-text');
  const validTime = document.querySelector('#valid');
  const cycle = document.querySelector('#cycle');
  const points = new Map();
  const worldWidth = 1440;
  const gridRows = 721;
  const radians = Math.PI / 180;
  const millerScale = worldWidth / (2 * Math.PI * 0.8);
  const pole = millerScale * Math.asinh(Math.tan(0.8 * Math.PI / 2));
  const worldHeight = 2 * pole;
  const maxZoom = 16;
  let boundaries;
  let snapshot;
  let location;
  let scale;
  let center = { x: worldWidth / 2, y: pole };
  let pixelRatio = 1;
  let redrawPending = false;
  let refreshing = false;
  let dragged = false;
  let refreshFailed = false;

  const mod = (value, range) => ((value % range) + range) % range;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const projectLatitude = lat => pole - millerScale * Math.asinh(Math.tan(lat * radians * 0.8));
  const unprojectLatitude = y => Math.atan(Math.sinh((pole - y) / millerScale)) / (radians * 0.8);
  const gridRow = y => clamp(Math.round((90 - unprojectLatitude(y)) * 4), 0, gridRows - 1);
  const width = () => canvas.width / pixelRatio;
  const height = () => canvas.height / pixelRatio;
  const fitZoom = () => Math.min(width() / worldWidth, height() / worldHeight);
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

  function bilinear(grid, start, end, left, right, fx, fy) {
    const a = grid[start + left] * (1 - fx) + grid[start + right] * fx;
    const b = grid[end + left] * (1 - fx) + grid[end + right] * fx;
    return (a * (1 - fy) + b * fy) / 100;
  }

  function windAt(x, y, vector = {}) {
    if (!snapshot?.east || y < 0 || y > worldHeight) return;
    const lat = unprojectLatitude(y);
    const column = mod(x, worldWidth);
    const row = clamp((90 - lat) * 4, 0, gridRows - 1);
    const left = Math.floor(column);
    const right = (left + 1) % worldWidth;
    const top = Math.floor(row);
    const bottom = Math.min(top + 1, gridRows - 1);
    const fx = column - left;
    const fy = row - top;
    const first = top * worldWidth;
    const second = bottom * worldWidth;
    vector.east = bilinear(snapshot.east, first, second, left, right, fx, fy);
    vector.north = bilinear(snapshot.north, first, second, left, right, fx, fy);
    vector.lat = lat;
    vector.speed = Math.sqrt(vector.east * vector.east + vector.north * vector.north);
    return vector;
  }

  const windVector = {};
  function windMotion(x, y, velocity) {
    const vector = windAt(x, y, windVector);
    if (!vector) return false;
    if (vector.speed < 0.05) {
      velocity.x = 0;
      velocity.y = 0;
      return true;
    }

    // Convert geographic tangent directions to the local Miller map direction.
    const latitude = vector.lat * radians;
    const dy = -vector.north * Math.max(0.00001, Math.cos(latitude)) / Math.cos(latitude * 0.8);
    const length = Math.sqrt(vector.east * vector.east + dy * dy);
    velocity.x = vector.east / length * vector.speed;
    velocity.y = dy / length * vector.speed;
    return true;
  }

  let windOverlay;
  try {
    windOverlay = globalThis.createFlowOverlay(document.querySelector('#wind-trails'), {
      sample: windMotion,
      getCamera: mapCamera,
    });
  } catch (error) {
    console.error(error);
  }
  delete globalThis.createFlowOverlay;

  function updateWindOverlay() {
    const available = Boolean(snapshot?.east && windOverlay);
    const active = available && windEnabled;
    windToggle.disabled = !available;
    windToggle.title = windOverlay ? (available ? 'Toggle wind animation' : 'Wind data unavailable') : 'Wind animation requires WebGL';
    windToggle.setAttribute('aria-pressed', active);
    windState.textContent = active ? 'ON' : 'OFF';
    windOverlay?.setEnabled(active);
    updateInspection();
  }

  windToggle.onclick = () => {
    windEnabled = !windEnabled;
    updateWindOverlay();
  };

  function constrain() {
    const halfHeight = Math.min(worldHeight / 2, height() / (2 * zoom()));
    center.y = clamp(center.y, halfHeight, worldHeight - halfHeight);
  }

  function draw() {
    redrawPending = false;
    const { left, top, factor } = mapCamera();
    const right = left + width() / factor;
    const first = Math.floor(left / worldWidth) * worldWidth;
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.clearRect(0, 0, width(), height());
    ctx.translate(-left * factor, -top * factor);
    ctx.scale(factor, factor);

    ctx.save();
    ctx.beginPath();
    ctx.rect(left - 1, 0, right - left + 2, worldHeight);
    ctx.clip();
    ctx.fillStyle = '#152831';
    ctx.fillRect(left - 1, 0, right - left + 2, worldHeight);

    if (snapshot) {
      // Draw the shared edge sample in both copies to keep the raster continuous.
      for (let x = first; x < right; x += worldWidth) {
        ctx.drawImage(snapshot.image, x - 0.5, 0, worldWidth + 1, worldHeight);
      }
    }

    for (let x = first; x < right; x += worldWidth) {
      ctx.save();
      ctx.translate(x, 0);
      drawOverlays(factor);
      ctx.restore();
    }
    ctx.restore();
  }

  function drawOverlays(factor) {
    if (!snapshot && boundaries) {
      ctx.fillStyle = '#263f48';
      ctx.fill(boundaries, 'evenodd');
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
    ctx.strokeStyle = snapshot ? '#17273438' : '#66828c50';
    ctx.stroke();
    if (boundaries) {
      ctx.lineWidth = 0.85 / factor;
      ctx.strokeStyle = snapshot ? '#242f3ca0' : '#708f98';
      ctx.stroke(boundaries);
    }
    if (location?.pinned) {
      ctx.beginPath();
      ctx.arc(location.x, projectLatitude(90 - location.y / 4), 4 / factor, 0, 2 * Math.PI);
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
    scale = clamp((zoom() / fitZoom()) * factor, 1, maxZoom);
    center.x = anchor.x - (point.x - width() / 2) / zoom();
    center.y = anchor.y - (point.y - height() / 2) / zoom();
    constrain();
    tooltip.hidden = true;
    scheduleDraw();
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
    location = { x: mod(Math.round(world.x), worldWidth), y: gridRow(world.y), world, pinned };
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

    const wind = windEnabled || !windOverlay ? windAt(location.world.x, location.world.y) : undefined;
    tipWind.hidden = !wind;
    if (wind) {
      const bearing = mod(Math.atan2(wind.east, wind.north) / radians, 360);
      const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
      const direction = wind.speed < 0.05
        ? 'Calm'
        : `${directions[Math.round(bearing / 45) % 8]} ${Math.round(bearing) % 360}°`;
      const speed = `${wind.speed.toFixed(1)} m/s`;
      tipWindSpeed.textContent = speed;
      tipWindDirection.textContent = direction;
      output.value += ` · Wind ${speed} · ${direction}`;
    }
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
    windOverlay?.resize(width(), height(), pixelRatio);
    scheduleDraw();
  }).observe(view);

  function loadBoundaries(polygons) {
    if (!polygons) return;
    boundaries = new Path2D();
    for (const polygon of polygons) {
      for (const ring of polygon) {
        ring.forEach(([lon, lat], index) => {
          const method = index ? 'lineTo' : 'moveTo';
          boundaries[method]((lon + 180) * 4, projectLatitude(lat));
        });
        boundaries.closePath();
      }
    }
    scheduleDraw();
  }

  const colorStops = ['#2454b0', '#298aa5', '#287754', '#aa7a36', '#ad344d'];
  const colors = colorStops.map(hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)));
  document.querySelector('.scale').style.backgroundImage = `linear-gradient(90deg, ${colorStops.join(', ')})`;
  function paint(values) {
    const image = document.createElement('canvas');
    image.width = worldWidth + 1;
    image.height = Math.ceil(worldHeight);
    const painter = image.getContext('2d');
    const pixels = painter.createImageData(image.width, image.height);
    for (let y = 0; y < image.height; y++) {
      const source = gridRow((y + 0.5) * worldHeight / image.height) * worldWidth;
      const target = y * image.width * 4;
      for (let x = 0; x < image.width; x++) {
        const position = (clamp(values[source + x % worldWidth], -1000, 1000) + 1000) / 500;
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

  async function readSnapshot(payload) {
    const compressed = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const data = await new Response(stream).arrayBuffer();
    const bytes = new Uint8Array(data);
    const end = bytes.indexOf(10);
    if (end < 0 || end > 512) throw new Error('Invalid snapshot header');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end)));
    const count = worldWidth * gridRows;
    const gridCounts = [0, 1, 2, 4];
    if (![1, 2, 3].includes(header.version) || header.width !== worldWidth || header.height !== gridRows ||
        bytes.length !== end + 1 + count * 2 * gridCounts[header.version] || !Number.isFinite(Date.parse(header.valid)) ||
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
        function decode(layer) {
          const field = new Int16Array(count);
          for (let i = 0; i < count; i++) {
            const value = grid.getInt16((count * layer + i) * 2, true);
            field[i] = header.version === 3 && i % worldWidth !== 0 ? field[i - 1] + value : value;
          }
          return field;
        }
        const values = decode(0);
        const temperatures = header.version >= 2 ? decode(1) : undefined;
        const east = header.version === 3 ? decode(2) : undefined;
        const north = header.version === 3 ? decode(3) : undefined;
        snapshot = { ...header, values, temperatures, east, north, image: paint(values) };
        validTime.dateTime = header.valid;
        validTime.textContent = stamp(header.valid);
        cycle.textContent = `Run ${stamp(header.run)}`;
        windOverlay?.refreshField();
        updateWindOverlay();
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
