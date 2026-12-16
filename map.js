{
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
      description: '2-meter air temperature compared with the 1991–2020 average.',
      source: 'NOAA GFS', layer: 'Wind', temperature: 'Current temperature', legend: 'Temperature anomaly',
      limit: 10, resolution: 100, calm: 0.05, motion: 1,
    },
    ocean: {
      file: 'ocean', global: 'budostackOceanSnapshot', enabled: enableMotion,
      title: 'Sea surface temperature anomaly',
      description: 'Sea surface temperature compared with the daily 1991–2020 average.',
      source: 'NOAA OISST / RTOFS', layer: 'Current', temperature: 'Sea surface temperature', legend: 'SST anomaly',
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
  const validTime = document.querySelector('#valid');
  const cycle = document.querySelector('#cycle');
  const points = new Map();
  const worldWidth = 1440;
  const gridRows = 721;
  const missing = -32768;
  const radians = Math.PI / 180;
  const millerScale = worldWidth / (2 * Math.PI * 0.8);
  const pole = millerScale * Math.asinh(Math.tan(0.8 * Math.PI / 2));
  const worldHeight = 2 * pole;
  const maxZoom = 16;
  let atmosphereBoundaries;
  let oceanBoundaries;
  let oceanPolygons;
  let loadingOceanBoundaries = false;
  let snapshot;
  let location;
  let scale;
  let center = { x: worldWidth / 2, y: pole };
  let pixelRatio = 1;
  let redrawPending = false;
  let dragged = false;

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

  function windAt(x, y, vector = {}) {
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
    let nearest;
    if (offset) {
      nearest = Math.round(row) * worldWidth + Math.round(column) % worldWidth;
      if (snapshot.east[nearest] === missing || snapshot.north[nearest] === missing) return;
    }
    vector.east = bilinear(snapshot.east, first, second, left, right, fx, fy, nearest) / mode.resolution;
    vector.north = bilinear(snapshot.north, first, second, left, right, fx, fy, nearest) / mode.resolution;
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
  delete globalThis.createFlowOverlay;

  function updateWindOverlay() {
    const available = Boolean(snapshot?.east && windOverlay);
    const active = available && mode.enabled;
    const layer = mode.layer;
    windToggle.disabled = !available;
    windToggle.title = windOverlay ? (available ? `Toggle ${layer.toLowerCase()} animation` : `${layer} data unavailable`) :
      `${layer} animation requires WebGL`;
    windToggle.setAttribute('aria-pressed', active);
    windState.textContent = active ? 'ON' : 'OFF';
    windOverlay?.setEnabled(active);
    updateInspection();
  }

  windToggle.onclick = () => {
    mode.enabled = !mode.enabled;
    updateWindOverlay();
  };

  function constrain() {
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

  function draw() {
    redrawPending = false;
    const { left, top, factor } = mapCamera();
    const right = left + width() / factor;
    const first = Math.floor(left / worldWidth) * worldWidth;
    const ocean = isOcean();
    landCanvas.hidden = !ocean;
    prepareLayer(ctx, left, top, right, factor);
    ctx.fillStyle = '#152831';
    ctx.fillRect(left - 1, 0, right - left + 2, worldHeight);

    if (snapshot) {
      // The atmosphere raster includes a shared sample at the date line.
      for (let x = first; x < right; x += worldWidth) {
        ctx.drawImage(snapshot.image, x - (ocean ? 0 : 0.5), 0, snapshot.image.width, worldHeight);
      }
    }

    // Ocean land sits above the SST raster and the separate WebGL current canvas.
    const overlay = ocean ? landCtx : ctx;
    const boundaries = ocean ? oceanBoundaries ?? atmosphereBoundaries : atmosphereBoundaries;
    if (ocean) prepareLayer(overlay, left, top, right, factor);
    for (let x = first; x < right; x += worldWidth) {
      overlay.save();
      overlay.translate(x, 0);
      const visibleBoundaries = ocean && oceanPolygons && right - left < worldWidth / 2
        ? visibleOceanBoundaries(left - x, top, right - x, top + height() / factor)
        : boundaries;
      drawOverlays(overlay, factor, visibleBoundaries, ocean || !snapshot);
      overlay.restore();
    }
    if (ocean) overlay.restore();
    ctx.restore();
  }

  function drawOverlays(ctx, factor, boundaries, fillLand) {
    if (fillLand && boundaries) {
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
    const redrawPin = pinned || location?.pinned;
    location = { world, pinned };
    updateInspection();
    tooltip.hidden = false;
    tooltip.style.left = `${clamp(point.x + 14, 4, width() - tooltip.offsetWidth - 4)}px`;
    tooltip.style.top = `${clamp(point.y + 14, 4, height() - tooltip.offsetHeight - 4)}px`;
    if (redrawPin) scheduleDraw();
  }

  function inspectionCell() {
    const { x, y } = location.world;
    if (isOcean()) {
      return {
        x: mod(Math.floor(x), worldWidth) + 0.5,
        y: clamp(Math.floor((90 - unprojectLatitude(y)) * 4), 0, gridRows - 2) + 0.5,
      };
    }
    return { x: mod(Math.round(x), worldWidth), y: gridRow(y) };
  }

  function oceanLandAt({ x, y }) {
    if (!isOcean() || !oceanPolygons) return false;
    const column = mod(x, worldWidth);
    landCtx.save();
    landCtx.resetTransform();
    let land = false;
    for (const polygon of oceanPolygons) {
      if (column >= polygon.left && column <= polygon.right && y >= polygon.top && y <= polygon.bottom &&
          landCtx.isPointInPath(polygon.path, column, y, 'evenodd')) land = !land;
    }
    landCtx.restore();
    return land;
  }

  function updateInspection() {
    if (!location) return;
    const { x, y } = inspectionCell();
    const lon = x / 4 - 180;
    const lat = 90 - y / 4;
    const coord = `${Math.abs(lat).toFixed(2)}°${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? 'W' : 'E'}`;
    const index = Math.floor(y) * worldWidth + Math.floor(x);
    const land = oceanLandAt(location.world);
    const temperature = land ? undefined : snapshot?.temperatures?.[index];
    const anomaly = land ? undefined : snapshot?.values[index];
    const temperatureText = temperature === undefined || (isOcean() && temperature === missing) ? '—' : `${(temperature / 100).toFixed(2)} °C`;
    const anomalyText = anomaly === undefined || (isOcean() && anomaly === missing) ? '—' : `${anomaly > 0 ? '+' : ''}${(anomaly / 100).toFixed(2)} °C`;
    tipTemperature.textContent = temperatureText;
    tipAnomaly.textContent = anomalyText;
    tipLocation.textContent = coord;
    const tempLabel = isOcean() ? 'SST' : 'Temp';
    output.value = isOcean() && temperatureText === '—' ? `${coord} · No SST data` :
      `${coord} · ${tempLabel} ${temperatureText} · Anomaly ${anomalyText}`;

    const wind = !land && (mode.enabled || !windOverlay) ? windAt(location.world.x, location.world.y) : undefined;
    tipWind.hidden = !wind;
    if (wind) {
      const bearing = mod(Math.atan2(wind.east, wind.north) / radians, 360);
      const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
      const direction = wind.speed < mode.calm
        ? 'Calm'
        : `${directions[Math.round(bearing / 45) % 8]} ${Math.round(bearing) % 360}°`;
      const speed = `${wind.speed.toFixed(isOcean() ? 2 : 1)} m/s`;
      tipWindSpeed.textContent = speed;
      tipWindDirection.textContent = direction;
      output.value += ` · ${mode.layer} ${speed} · ${direction}`;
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
    landCanvas.width = canvas.width;
    landCanvas.height = canvas.height;
    constrain();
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

  function visibleOceanBoundaries(left, top, right, bottom) {
    const path = new Path2D();
    for (const polygon of oceanPolygons) {
      if (polygon.right >= left && polygon.left <= right && polygon.bottom >= top && polygon.top <= bottom) {
        path.addPath(polygon.path);
      }
    }
    return path;
  }

  async function loadOceanBoundaries() {
    if (oceanBoundaries || loadingOceanBoundaries) return;
    loadingOceanBoundaries = true;
    try {
      const polygons = await loadScriptValue('assets/ocean-world.js', 'budostackOceanWorld');
      oceanBoundaries = new Path2D();
      oceanPolygons = polygons.map(rings => {
        const polygon = { path: new Path2D(), left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
        addPolygon(polygon.path, rings, polygon);
        oceanBoundaries.addPath(polygon.path);
        return polygon;
      });
      if (isOcean()) {
        updateInspection();
        scheduleDraw();
      }
    } catch (error) {
      console.error(error);
    } finally {
      loadingOceanBoundaries = false;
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
        if (ocean && value === missing) continue;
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
    const gridCounts = [0, 1, 2, 4, 4];
    if (!(ocean ? [4] : [1, 2, 3]).includes(header.version) || header.width !== worldWidth || header.height !== rows ||
        bytes.length !== end + 1 + count * 2 * gridCounts[header.version] || !Number.isFinite(Date.parse(header.valid)) ||
        !Number.isFinite(Date.parse(ocean ? header.currentValid : header.run))) throw new Error('Invalid model data');
    return { header, grid: new DataView(data, end + 1), count };
  }

  const stamp = date => `${date.slice(0, 10)} ${date.slice(11, 16)} UTC`;
  function displayTime(element, value) {
    if (value) element.dateTime = value;
    else element.removeAttribute('datetime');
    element.textContent = value ? stamp(value) : '—';
  }

  function updateSchedule() {
    // Match the UTC cron slots in atmosphere.yml and ocean.yml.
    const interval = (isOcean() ? 3 : 1) * 3600000;
    const offset = (isOcean() ? 27 : 47) * 60000;
    const next = (Math.floor((Date.now() - offset) / interval) + 1) * interval + offset;
    displayTime(document.querySelector('#next-update'), new Date(next).toISOString());
  }

  function updateStatus() {
    updateSchedule();
    const hour = 60 * 60 * 1000;
    const now = Date.now();
    const age = snapshot ? now - Date.parse(snapshot.valid) : Infinity;
    const fresh = !mode.failed && age < (isOcean() ? 48 : 3) * hour &&
      (!isOcean() || now - Date.parse(snapshot.currentValid) < 36 * hour);
    status.dataset.live = fresh;
    if (isOcean()) {
      statusText.textContent = fresh ? (snapshot.preliminary ? 'Preliminary SST analysis' : 'Latest SST analysis') :
        snapshot ? 'Stale or unavailable update · Last ocean data' : mode.refreshing ? 'Loading ocean data' : 'Ocean data unavailable';
    } else {
      statusText.textContent = fresh ? 'Current model estimate' :
        snapshot ? 'Stale or unavailable update · Last model' : 'Model data unavailable';
    }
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

  async function fetchSnapshot(layerMode) {
    const path = `data/${layerMode.file}.js`;
    if (window.location.protocol === 'file:' && layerMode === modes.ocean) {
      return loadScriptValue(path, layerMode.global);
    }
    const response = await fetch(path, { cache: 'no-cache', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Snapshot unavailable');
    const script = await response.text();
    const match = /^globalThis\.([A-Za-z]+) = '([A-Za-z0-9+/=]+)';\s*$/.exec(script);
    if (match?.[1] !== layerMode.global) throw new Error('Invalid snapshot data file');
    return match[2];
  }

  function showSnapshot() {
    snapshot = mode.snapshot;
    document.querySelector('#valid-label').textContent = isOcean() ? 'SST' : 'Air & wind';
    document.querySelector('#cycle-label').textContent = isOcean() ? 'Currents' : 'GFS run';
    displayTime(validTime, snapshot?.valid);
    displayTime(cycle, isOcean() ? snapshot?.currentValid : snapshot?.run);
    displayTime(document.querySelector('#last-update'), snapshot?.updatedAt);
    windOverlay?.refreshField();
    updateWindOverlay();
    scheduleDraw();
    updateStatus();
  }

  async function refresh(layerMode = mode, initialPayload) {
    if (layerMode.refreshing) return;
    layerMode.refreshing = true;
    if (layerMode === mode && isOcean() && !snapshot) showSnapshot();
    try {
      const { header, grid, count } = await readSnapshot(initialPayload ?? await fetchSnapshot(layerMode), layerMode);
      const previous = layerMode.snapshot;
      if (!previous || previous.valid !== header.valid || previous.run !== header.run ||
          previous.currentValid !== header.currentValid || previous.preliminary !== header.preliminary ||
          previous.updatedAt !== header.updatedAt || previous.version !== header.version) {
        function decode(layer) {
          const field = new Int16Array(count);
          for (let i = 0; i < count; i++) {
            const value = grid.getInt16((count * layer + i) * 2, true);
            field[i] = header.version >= 3 && i % worldWidth !== 0 ? field[i - 1] + value : value;
          }
          return field;
        }
        const values = decode(0);
        const temperatures = header.version >= 2 ? decode(1) : undefined;
        const east = header.version >= 3 ? decode(2) : undefined;
        const north = header.version >= 3 ? decode(3) : undefined;
        layerMode.snapshot = { ...header, values, temperatures, east, north, image: paint(values, layerMode) };
      }
      layerMode.failed = false;
    } catch (error) {
      console.error(error);
      layerMode.failed = true;
    } finally {
      layerMode.refreshing = false;
      if (layerMode === mode) {
        if (snapshot !== mode.snapshot || !snapshot) showSnapshot();
        else updateStatus();
      }
    }
  }

  for (const button of modeButtons) {
    button.onclick = () => {
      if (modes[button.value] === mode) return;
      mode = modes[button.value];
      const ocean = isOcean();
      for (const option of modeButtons) option.setAttribute('aria-pressed', option === button);
      document.querySelector('#map-title').textContent = mode.title;
      document.querySelector('#map-description').textContent = mode.description;
      document.querySelector('#map-source').textContent = mode.source;
      document.querySelector('#flow-label').textContent = ocean ? 'CURRENTS' : 'WIND';
      document.querySelector('#tip-temperature-label').textContent = mode.temperature;
      document.querySelector('#tip-speed-label').textContent = `${mode.layer} speed`;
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
      if (ocean) loadOceanBoundaries();
      if (!mode.snapshot || window.location.protocol !== 'file:') refresh();
    };
  }

  updateSchedule();
  setInterval(updateSchedule, 10000);
  atmosphereBoundaries = makeBoundaries(globalThis.budostackWorld);
  scheduleDraw();
  refresh(modes.atmosphere, globalThis.budostackSnapshot);
  delete globalThis.budostackWorld;
  delete globalThis.budostackSnapshot;

  if (window.location.protocol !== 'file:') {
    setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refresh();
    });
  }
}
