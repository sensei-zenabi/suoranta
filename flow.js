{
  const spacing = 16;
  // Interpolation keeps drawing smooth at 60 FPS while RK2 advances at 30 Hz.
  const timeStep = 1 / 30;
  const historySize = 7;
  const defaultTrailStyle = { historyTicks: 4, opacity: 0.68 };
  const verticesPerTrail = 2 * (historySize + 1) + 2;
  const valuesPerVertex = 4;
  const vertexSource = `
    attribute vec4 vertex;
    uniform vec2 size;
    varying mediump float opacity;
    varying mediump float edge;
    void main() {
      gl_Position = vec4(vertex.xy / size * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
      opacity = vertex.z;
      edge = vertex.w;
    }
  `;
  const fragmentSource = `
    precision mediump float;
    varying mediump float opacity;
    varying mediump float edge;
    void main() {
      float coverage = 1.0 - smoothstep(0.25, 1.0, abs(edge));
      gl_FragColor = vec4(1.0, 1.0, 1.0, opacity * coverage);
    }
  `;

  function compile(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  // The field writes projected velocity into the supplied object and returns false at
  // missing points. The caller supplies wrapping, projection, and the source of the field.
  globalThis.createFlowOverlay = function createFlowOverlay(canvas, {
    sample, getCamera, getSpacingScale = () => 1, getTrailStyle = () => undefined, speedScale = 1.55,
  }) {
    const gl = canvas.getContext('webgl', { alpha: true, antialias: false });
    if (!gl) return null;

    let size;
    let width, height, vertices;
    let layout;
    let particles = [];
    let used = 0;
    let previousTime;
    let accumulated = 0;
    let untilBalance = 0.45;
    let lastFactor;
    let zoomChangedAt = 0;
    let frame;
    let enabled = false;
    let fieldChanged = false;
    let historyStep = defaultTrailStyle.historyTicks * timeStep;
    const velocity = { x: 0, y: 0 };
    const position = { x: 0, y: 0 };

    function initialize() {
      const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
      const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
      const program = gl.createProgram();
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program));
      }
      gl.useProgram(program);
      size = gl.getUniformLocation(program, 'size');
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      const attribute = gl.getAttribLocation(program, 'vertex');
      gl.enableVertexAttribArray(attribute);
      gl.vertexAttribPointer(attribute, valuesPerVertex, gl.FLOAT, false, 0, 0);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    function allocate() {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(size, width, height);
      gl.bufferData(gl.ARRAY_BUFFER, vertices.byteLength, gl.DYNAMIC_DRAW);
    }

    function resize(nextWidth, nextHeight, pixelRatio) {
      if (!(nextWidth > 0 && nextHeight > 0)) return;
      if (width === nextWidth && height === nextHeight &&
          canvas.width === Math.round(nextWidth * pixelRatio) &&
          canvas.height === Math.round(nextHeight * pixelRatio)) return;
      width = nextWidth;
      height = nextHeight;
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      const capacity = Math.max(1, Math.round(width / spacing)) * Math.max(1, Math.round(height / spacing));
      vertices = new Float32Array(capacity * verticesPerTrail * valuesPerVertex);
      layout = undefined;
      if (!gl.isContextLost()) allocate();
    }

    // Midpoint RK2 samples the velocity again at the estimated half-step position.
    function integrate(x, y, step, factor) {
      const distance = step * speedScale / factor;
      if (!sample(x, y, velocity) ||
          !sample(x + velocity.x * distance / 2, y + velocity.y * distance / 2, velocity)) return false;
      position.x = x + velocity.x * distance;
      position.y = y + velocity.y * distance;
      return true;
    }

    function seed(particle, camera, area, cell, initial = false) {
      const x = (cell % area.columns + 0.15 + Math.random() * 0.7) * width / area.columns;
      const y = area.top + (Math.floor(cell / area.columns) + 0.15 + Math.random() * 0.7) * area.height / area.rows;
      particle.x = particle.previousX = camera.left + x / camera.factor;
      particle.y = particle.previousY = camera.top + y / camera.factor;
      particle.life = 8 + Math.random() * 6;
      particle.age = initial ? Math.random() * (particle.life - 1) : 0.27;
      particle.invalid = sample(particle.x, particle.y, velocity) ? 0 : 0.01;
      particle.sampleTime = 0;
      primeTrail(particle, camera.factor);
    }

    function primeTrail(particle, factor) {
      // Backtrace the first few samples so a newly visible trail does not grow from a dot.
      let { x, y } = particle;
      for (let i = historySize - 1; i >= 0; i--) {
        if (integrate(x, y, -historyStep, factor)) {
          x = position.x;
          y = position.y;
        }
        particle.trail[i * 2] = x;
        particle.trail[i * 2 + 1] = y;
      }
      particle.cursor = 0;
      particle.sampleTime = 0;
    }

    function newParticle() {
      return { trail: new Float64Array(historySize * 2) };
    }

    function screenCell(x, y, area) {
      const col = Math.min(area.columns - 1, Math.floor(x * area.columns / width));
      const row = Math.min(area.rows - 1, Math.floor((y - area.top) * area.rows / area.height));
      return row * area.columns + col;
    }

    function screenPosition(particle, camera) {
      particle.sx = (particle.x - camera.left) * camera.factor;
      particle.sy = (particle.y - camera.top) * camera.factor;
    }

    function visible(particle, area, margin = 0) {
      return particle.sx >= -margin && particle.sx < width + margin &&
        particle.sy >= area.top - margin && particle.sy < area.top + area.height + margin;
    }

    function currentArea(camera) {
      const trailSpacing = spacing * Math.max(1, getSpacingScale());
      const top = Math.max(0, -camera.top * camera.factor);
      const bottom = Math.min(height, ((camera.bottom ?? Infinity) - camera.top) * camera.factor);
      const visibleHeight = Math.max(0, bottom - top);
      return {
        top, height: visibleHeight,
        columns: Math.max(1, Math.round(width / trailSpacing)),
        rows: visibleHeight > 0 ? Math.max(1, Math.round(visibleHeight / trailSpacing)) : 0,
      };
    }

    function updateLayout(camera, time) {
      if (camera.factor !== lastFactor) {
        lastFactor = camera.factor;
        zoomChangedAt = time;
      }
      const area = currentArea(camera);
      const change = layout ? Math.abs(Math.log(camera.factor / layout.factor)) : Infinity;
      const areaChanged = !layout || area.rows !== layout.rows || area.columns !== layout.columns;
      if (!areaChanged && (change === 0 || (change < Math.log(1.1) && time - zoomChangedAt < 55))) {
        layout.top = area.top;
        layout.height = area.height;
        return;
      }

      // Keep visible tracks during zoom. Reuse the excess in newly exposed cells.
      const cells = Array(area.columns * area.rows).fill(null);
      const spare = [];
      for (const particle of particles) {
        screenPosition(particle, camera);
        if (visible(particle, area)) {
          const cell = screenCell(particle.sx, particle.sy, area);
          if (!cells[cell]) {
            cells[cell] = particle;
            if (change >= Math.log(1.25)) primeTrail(particle, camera.factor);
            continue;
          }
        }
        spare.push(particle);
      }
      particles = cells.map((particle, cell) => {
        if (particle) return particle;
        const next = spare.pop() ?? newParticle();
        seed(next, camera, area, cell, !layout);
        return next;
      });
      layout = { ...area, factor: camera.factor, occupancy: new Uint16Array(cells.length) };
      untilBalance = 0.45;
    }

    function advance(particle, factor) {
      particle.previousX = particle.x;
      particle.previousY = particle.y;
      particle.age += timeStep;
      if (!integrate(particle.x, particle.y, timeStep, factor)) {
        particle.invalid += timeStep;
        return;
      }
      particle.invalid = 0;
      particle.x = position.x;
      particle.y = position.y;
      particle.sampleTime += timeStep;
      if (particle.sampleTime + 1e-8 >= historyStep) {
        particle.trail[particle.cursor * 2] = particle.previousX;
        particle.trail[particle.cursor * 2 + 1] = particle.previousY;
        particle.cursor = (particle.cursor + 1) % historySize;
        particle.sampleTime -= historyStep;
      }
    }

    function sparseCell(occupancy) {
      let best = Math.floor(Math.random() * occupancy.length);
      for (let i = 0; i < 12 && occupancy[best] > 0; i++) {
        const cell = Math.floor(Math.random() * occupancy.length);
        if (occupancy[cell] < occupancy[best]) best = cell;
      }
      return best;
    }

    function renewParticles(camera, delta) {
      const { occupancy } = layout;
      occupancy.fill(0);
      for (const particle of particles) {
        screenPosition(particle, camera);
        if (visible(particle, layout) && particle.age < particle.life && particle.invalid < 0.4) {
          occupancy[screenCell(particle.sx, particle.sy, layout)]++;
        }
      }
      for (const particle of particles) {
        if (particle.age >= particle.life || particle.invalid >= 0.4 || !visible(particle, layout, 12)) {
          const cell = sparseCell(occupancy);
          seed(particle, camera, layout, cell);
          screenPosition(particle, camera);
          occupancy[cell]++;
        }
      }

      untilBalance -= delta;
      if (untilBalance > 0 || !particles.length) return;
      untilBalance = 0.45;
      // Periodically fill broader gaps from crowded regions without resetting the flow.
      const area = {
        top: layout.top,
        height: layout.height,
        columns: Math.max(1, Math.round(layout.columns / 3)),
        rows: Math.max(1, Math.round(layout.rows / 3)),
      };
      const counts = new Uint16Array(area.columns * area.rows);
      const expected = particles.length / counts.length;
      for (const particle of particles) {
        if (visible(particle, area)) counts[screenCell(particle.sx, particle.sy, area)]++;
      }
      const gaps = [];
      for (let cell = 0; cell < counts.length; cell++) {
        if (counts[cell] >= expected * 0.65) continue;
        const x = (cell % area.columns + 0.5) * width / area.columns;
        const y = area.top + (Math.floor(cell / area.columns) + 0.5) * area.height / area.rows;
        if (sample(camera.left + x / camera.factor, camera.top + y / camera.factor, velocity)) gaps.push(cell);
      }
      if (!gaps.length) return;
      let budget = Math.ceil(particles.length * 0.035);
      let destination = 0;
      for (const particle of particles) {
        if (particle.age < 2.5 || !visible(particle, area)) continue;
        const source = screenCell(particle.sx, particle.sy, area);
        if (counts[source] <= expected * 1.3) continue;
        const target = gaps[destination];
        counts[source]--;
        counts[target]++;
        seed(particle, camera, area, target);
        if (counts[target] >= expected * 0.85) destination++;
        if (--budget === 0 || destination >= gaps.length) break;
      }
    }

    function vertex(x, y, opacity, edge) {
      vertices[used++] = x;
      vertices[used++] = y;
      vertices[used++] = opacity;
      vertices[used++] = edge;
    }

    function edgePair(x, y, sideX, sideY, opacity, first) {
      // Degenerate triangles join independent trail strips into one GPU draw.
      if (first && used) {
        const last = used - valuesPerVertex;
        vertex(vertices[last], vertices[last + 1], vertices[last + 2], vertices[last + 3]);
        vertex(x + sideX, y + sideY, opacity, 1);
      }
      vertex(x + sideX, y + sideY, opacity, 1);
      vertex(x - sideX, y - sideY, opacity, -1);
    }

    function addTrail(particle, { left, top, factor }, fraction, peakOpacity) {
      const opacity = peakOpacity * Math.max(0, Math.min(1, particle.age * 2.2, (particle.life - particle.age) * 1.3,
        1 - particle.invalid / 0.4));
      if (!opacity) return;
      const { trail, cursor } = particle;
      const x = particle.previousX + (particle.x - particle.previousX) * fraction;
      const y = particle.previousY + (particle.y - particle.previousY) * fraction;
      const headX = (x - left) * factor;
      const headY = (y - top) * factor;
      let lastX = (trail[cursor * 2] - left) * factor;
      let lastY = (trail[cursor * 2 + 1] - top) * factor;
      let lastSideX = 0, lastSideY = 0, lastAlpha = 0;
      let started = false;
      for (let i = 0; i <= historySize; i++) {
        const index = ((cursor + i) % historySize) * 2;
        const next = ((cursor + i + 1) % historySize) * 2;
        const px = i === historySize ? headX : (trail[index] - left) * factor;
        const py = i === historySize ? headY : (trail[index + 1] - top) * factor;
        const nextX = i >= historySize - 1 ? headX : (trail[next] - left) * factor;
        const nextY = i >= historySize - 1 ? headY : (trail[next + 1] - top) * factor;
        const dx = nextX - lastX;
        const dy = nextY - lastY;
        const length = Math.sqrt(dx * dx + dy * dy);
        const progress = i / historySize;
        const halfWidth = 0.4 + 0.45 * progress;
        const sx = length > 0.001 ? -dy * halfWidth / length : lastSideX;
        const sy = length > 0.001 ? dx * halfWidth / length : lastSideY;
        const alpha = opacity * progress * progress;
        if (i > 0) {
          const segmentX = px - lastX;
          const segmentY = py - lastY;
          if (segmentX * segmentX + segmentY * segmentY < 0.04) continue;
          if (!started) {
            edgePair(lastX, lastY, lastSideX, lastSideY, lastAlpha, true);
            started = true;
          }
          edgePair(px, py, sx, sy, alpha, false);
        }
        lastX = px;
        lastY = py;
        lastSideX = sx;
        lastSideY = sy;
        lastAlpha = alpha;
      }
      if (!started && particle.invalid === 0) {
        edgePair(headX - 0.7, headY, 0, 0.7, opacity * 0.55, true);
        edgePair(headX + 0.7, headY, 0, 0.7, opacity * 0.55, false);
      }
    }

    function draw(time) {
      frame = undefined;
      if (!enabled || gl.isContextLost()) return;
      const delta = previousTime === undefined ? 0 : Math.min((time - previousTime) / 1000, 0.1);
      previousTime = time;
      used = 0;
      if (vertices) {
        const camera = getCamera();
        const trailStyle = getTrailStyle() ?? defaultTrailStyle;
        // Show a longer trail by spacing out its history samples. Keep the RK2 step fixed.
        historyStep = trailStyle.historyTicks * timeStep;
        updateLayout(camera, time);
        if (fieldChanged) {
          for (const particle of particles) primeTrail(particle, camera.factor);
          fieldChanged = false;
        }
        accumulated += delta;
        while (accumulated + 1e-8 >= timeStep) {
          for (const particle of particles) advance(particle, camera.factor);
          accumulated = Math.max(0, accumulated - timeStep);
        }
        renewParticles(camera, delta);
        const fraction = accumulated / timeStep;
        for (const particle of particles) addTrail(particle, camera, fraction, trailStyle.opacity);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (used) {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices.subarray(0, used));
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, used / valuesPerVertex);
        }
      }
      frame = requestAnimationFrame(draw);
    }

    function setEnabled(next) {
      enabled = next;
      canvas.hidden = !enabled;
      if (!enabled && frame !== undefined) {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
      if (enabled && frame === undefined && !gl.isContextLost()) {
        previousTime = undefined;
        accumulated = 0;
        frame = requestAnimationFrame(draw);
      }
    }

    initialize();
    canvas.addEventListener('webglcontextlost', event => event.preventDefault());
    canvas.addEventListener('webglcontextrestored', () => {
      initialize();
      if (vertices) allocate();
      setEnabled(enabled);
    });
    return {
      resize,
      setEnabled,
      refreshField() { fieldChanged = true; },
    };
  };
}
