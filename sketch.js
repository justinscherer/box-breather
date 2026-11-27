// box breather — p5.js sketch

const CELL = 8;            // pixel size (px), shared by the block and the floating pixels
const BORDER = 5;          // border stroke (px)
const DOT = 15;            // corner dot diameter (px)
const GAP = 6;             // minimum white gap between border's inner edge and the noise block (px)
const SIZE_RATIO = 0.3;    // square width as fraction of viewport width
const MIN_SIDE = 220;      // floor so the square stays tappable on phones
const MAX_FIT = 0.8;       // never exceed this fraction of the shorter viewport side

const PHASE_MS = 6000;     // one side of the box
const CYCLE_MS = PHASE_MS * 4;
const CYCLES = 12;         // 12 × 24s = 4:48, last full box within 5 min
const SESSION_MS = CYCLE_MS * CYCLES;

// noise ripple
const NOISE_SCALE = 0.12;  // spatial frequency of the field (per cell)
const DRIFT = 0.00012;     // sideways flow of the field, per ms
const EVOLVE = 0.00006;    // how fast the field changes shape, per ms
const WHITE_START = 0.48;  // noise value where a white square starts to appear (lower = more white)
const WHITE_FULL = 0.58;   // noise value where it fills its whole cell

// session choreography (times in session ms)
//   burst → bottom heap → whole heap lets go like a bunch of balloons → cloud drifting
//   around the middle of the viewport → rises to the top for the finish → pours home
const HEAP_RATIO = 0.3;    // bottom heap fills this fraction of the viewport height
const SQ_CLEAR = Math.ceil(DOT / 2) + 6; // pixels keep this far from the square's edge (px)
const RELEASE_AT = 12000;  // the whole heap lets go at once
const RELEASE_SPREAD = 2500; // surface lifts first, the rest a heartbeat or two behind
const ASCEND_AT = SESSION_MS - 50000; // cloud rises to the top heap for the finish
const ASCEND_SPREAD = 8000;
const CLOUD_TOP = 0.1;     // cloud band, as fractions of viewport height
const CLOUD_BOTTOM = 0.9;
const WANDER = 36;         // how far a drifting pixel roams around its spot in the cloud (px)
const POUR_STAGGER = 4000; // real ms over which pixels leave to pour back into the box
const POUR_TIMEOUT = 25000;// safety: pour ends after this many real ms no matter what

// motion per kind: 0 burst, 1 ascend, 2 pour, 3 drift (speeds in px per 60fps frame)
const MAXV = [2.6, 0.9, 2.2, 0.55];
const STEER = [0.06, 0.02, 0.05, 0.012]; // how quickly velocity eases toward the desired one
const SLOW = [140, 160, 120, 220];       // arrival radius: pixels ease to a stop inside this distance
const FLOW = [0.5, 0.35, 0.25, 0.3];     // gentle sideways sway while travelling
const MASK = [0b110, 0b111, 0b110, 0b111]; // obstacles each kind avoids: bit0 square, bit1 title, bit2 about
const VARIES = [false, true, false, true]; // kinds where each pixel keeps its own speed
const AVOID_R = 70;                // obstacle influence radius (px)
const REPEL = 1.2;                 // outward push near an obstacle (× the kind's max speed)

// debug: ?speed=10 runs the session 10× faster
const SPEED = Math.max(0.01, parseFloat(new URLSearchParams(location.search).get('speed')) || 1);

let sq = { x: 0, y: 0, side: 0 };
let block = { x: 0, y: 0, side: 0 };  // noise block, inset inside the border
let cols = 0;                          // block is cols × cols cells of CELL px
let obstacles = [];                    // rects particle *centres* must stay out of

let state = 'idle';        // 'idle' | 'session' | 'pour'
let sessionStart = 0;
let pourStart = 0;

// particles
let N = 0;
let px, py, vx, vy;        // position (centre) and velocity
let gx, gy;                // current goal
let bx, by, tx, ty;        // bottom-heap slot and top-heap slot
let ox, oy;                // block cell the particle came from
let hx, hy;                // home spot in the drifting cloud
let wf1, wf2, wp1, wp2;    // each pixel's own slow wander (frequencies, phases)
let spd;                   // each pixel's own speed factor, so the cloud doesn't move in lockstep
let hold;                  // session ms a pixel waits before following its new goal
let kind, flying;
let rippleK;               // cached white-square size (0..1), refreshed every other frame
let act = 0;               // 0 burst/heap, 1 cloud, 2 ascend
let pourOrder, pourGX, pourGY;
let nextPour = 0;

function setup() {
  const c = createCanvas(windowWidth, windowHeight);
  c.parent('stage');
  pixelDensity(1);
  c.elt.addEventListener('pointerdown', onPointerDown);
  // touch browsers only allow audio after a finished tap, so unlock again on release
  c.elt.addEventListener('pointerup', () => Sound.unlock());
  c.elt.addEventListener('touchend', () => Sound.unlock());
  layout();
}

function windowResized() {
  resizeCanvas(windowWidth, windowHeight);
  layout();
  if (state === 'session') {
    buildParticles();
    snapToSchedule(sessionElapsed());
  } else if (state === 'pour') {
    state = 'idle';
  }
}

// ---------------------------------------------------------------- layout

function layout() {
  const fit = Math.min(windowWidth, windowHeight) * MAX_FIT;
  const side = Math.round(Math.min(Math.max(windowWidth * SIZE_RATIO, MIN_SIDE), fit));
  sq = {
    side,
    x: Math.round((width - side) / 2),
    y: Math.round((height - side) / 2),
  };

  // block: whole cells of exactly CELL px, centred inside the border plus a white gap
  const inset = Math.ceil((BORDER + 1) / 2) + GAP;
  cols = Math.max(1, Math.floor((side - inset * 2) / CELL));
  const bs = cols * CELL;
  block = { side: bs, x: sq.x + Math.round((side - bs) / 2), y: sq.y + Math.round((side - bs) / 2) };

  // obstacles, grown by half a cell so a pixel's square never touches them
  const h = CELL / 2;
  const grow = (r, m) => {
    const o = { x0: r.x0 - m, y0: r.y0 - m, x1: r.x1 + m, y1: r.y1 + m };
    o.cx = (o.x0 + o.x1) / 2;
    o.cy = (o.y0 + o.y1) / 2;
    return o;
  };
  const dom = (sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x0: Math.floor(r.left), y0: Math.floor(r.top), x1: Math.ceil(r.right), y1: Math.ceil(r.bottom) };
  };
  obstacles = [
    grow({ x0: sq.x, y0: sq.y, x1: sq.x + side, y1: sq.y + side }, SQ_CLEAR + h),
    grow(dom('.title'), h),
    grow(dom('.about'), h),
  ];
}

function slotBlocked(x, y) {
  for (const o of obstacles) {
    if (x > o.x0 && x < o.x1 && y > o.y0 && y < o.y1) return true;
  }
  return false;
}

// pair particles with targets so neighbours stay neighbours: both lists go top-to-bottom,
// and inside each band of `chunk` they're matched left-to-right
function assignCoherent(order, srcX, targets, chunk, set) {
  for (let s = 0; s < order.length; s += chunk) {
    const P = order.slice(s, s + chunk).sort((a, b) => srcX[a] - srcX[b]);
    const T = [];
    for (let j = 0; j < P.length; j++) T.push(targets[(s + j) % targets.length]);
    T.sort((a, b) => a.x - b.x);
    for (let j = 0; j < P.length; j++) set(P[j], T[j]);
  }
}

// spread-out spots for the drifting cloud: a jittered grid over the middle band,
// kept far enough from the box and labels that wandering never reaches them
function cloudHomes(n) {
  const y0 = height * CLOUD_TOP, y1 = height * CLOUD_BOTTOM;
  const keep = WANDER + 6;
  const free = (x, y) => {
    for (const o of obstacles) {
      if (x > o.x0 - keep && x < o.x1 + keep && y > o.y0 - keep && y < o.y1 + keep) return false;
    }
    return true;
  };

  let freeArea = 0;
  for (let y = y0; y < y1; y += 4) for (let x = 0; x < width; x += 4) if (free(x, y)) freeArea += 16;

  let s = Math.max(2, Math.sqrt(freeArea / n));
  let pts = [];
  for (let tries = 0; tries < 30; tries++) {
    pts = [];
    for (let y = y0 + s / 2; y < y1; y += s) {
      for (let x = CELL + s / 2; x < width - CELL; x += s) {
        const jx = x + (Math.random() - 0.5) * s * 0.7;
        const jy = y + (Math.random() - 0.5) * s * 0.7;
        if (free(jx, jy)) pts.push({ x: jx, y: jy });
      }
    }
    if (pts.length >= n) break;
    s *= 0.95;
  }
  // thin evenly at random down to n, then order top-to-bottom
  for (let i = pts.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pts[i], pts[j]] = [pts[j], pts[i]];
  }
  pts.length = Math.min(pts.length, n);
  if (pts.length === 0) pts.push({ x: width / 2, y: height / 2 });
  return pts.sort((a, b) => a.y - b.y);
}

// ---------------------------------------------------------------- particles

function buildParticles() {
  const gridCols = Math.floor(width / CELL);
  const offX = Math.round((width - gridCols * CELL) / 2);
  const heapRows = Math.max(1, Math.round((height * HEAP_RATIO) / CELL));

  // bottom heap: every free slot in the bottom 30%, bottom-aligned
  const bottom = [];
  for (let r = 0; r < heapRows; r++) {
    const y = height - r * CELL - CELL / 2;
    for (let c = 0; c < gridCols; c++) {
      const x = offX + c * CELL + CELL / 2;
      if (!slotBlocked(x, y)) bottom.push({ x, y });
    }
  }

  const cells = cols * cols;
  N = Math.max(bottom.length, cells);
  if (bottom.length === 0) bottom.push({ x: width / 2, y: height - CELL / 2 });

  // top heap: free slots from the top edge down, as many as there are particles
  const top = [];
  for (let r = 0; top.length < N && r * CELL < height; r++) {
    const y = r * CELL + CELL / 2;
    for (let c = 0; c < gridCols && top.length < N; c++) {
      const x = offX + c * CELL + CELL / 2;
      if (!slotBlocked(x, y)) top.push({ x, y });
    }
  }
  if (top.length === 0) top.push({ x: width / 2, y: CELL / 2 });

  px = new Float32Array(N); py = new Float32Array(N);
  vx = new Float32Array(N); vy = new Float32Array(N);
  gx = new Float32Array(N); gy = new Float32Array(N);
  bx = new Float32Array(N); by = new Float32Array(N);
  tx = new Float32Array(N); ty = new Float32Array(N);
  ox = new Float32Array(N); oy = new Float32Array(N);
  hx = new Float32Array(N); hy = new Float32Array(N);
  wf1 = new Float32Array(N); wf2 = new Float32Array(N);
  wp1 = new Float32Array(N); wp2 = new Float32Array(N);
  spd = new Float32Array(N); hold = new Float32Array(N);
  kind = new Uint8Array(N); flying = new Uint8Array(N);
  rippleK = new Float32Array(N);

  for (let i = 0; i < N; i++) {
    // wander periods of 30–70 s, so the cloud breathes slowly
    wf1[i] = (Math.PI * 2) / (30000 + Math.random() * 40000);
    wf2[i] = (Math.PI * 2) / (30000 + Math.random() * 40000);
    wp1[i] = Math.random() * Math.PI * 2;
    wp2[i] = Math.random() * Math.PI * 2;
    spd[i] = 0.7 + Math.random() * 0.6;
  }

  // every block cell emits at least one particle; extras are spread evenly
  for (let i = 0; i < N; i++) {
    const cell = Math.floor((i * cells) / N);
    ox[i] = block.x + (cell % cols) * CELL + CELL / 2;
    oy[i] = block.y + Math.floor(cell / cols) * CELL + CELL / 2;
  }

  // burst mapping: left of the block → left of the heap, so the spill fans out calmly
  const byOrigin = [...Array(N).keys()].sort((a, b) => ox[a] - ox[b] || oy[a] - oy[b]);
  const slots = [...Array(N).keys()].map((j) => bottom[j % bottom.length]);
  const slotOrder = [...Array(N).keys()].sort((a, b) => slots[a].x - slots[b].x || slots[a].y - slots[b].y);
  for (let k = 0; k < N; k++) {
    const i = byOrigin[k];
    const s = slots[slotOrder[k]];
    bx[i] = s.x;
    by[i] = s.y;
  }

  // cloud: the heap's surface takes the highest spots, left stays left
  const byHeap = [...Array(N).keys()].sort((a, b) => by[a] - by[b]);
  assignCoherent(byHeap, bx, cloudHomes(N), gridCols, (i, s) => { hx[i] = s.x; hy[i] = s.y; });

  // finish: the highest pixels in the cloud take the top rows of the top heap
  const byCloud = [...Array(N).keys()].sort((a, b) => hy[a] - hy[b]);
  assignCoherent(byCloud, hx, top, gridCols, (i, s) => { tx[i] = s.x; ty[i] = s.y; });

  act = 0;
}

function launch(i, k, x, y) {
  kind[i] = k;
  gx[i] = x;
  gy[i] = y;
  flying[i] = 1;
}

function startSession() {
  layout();
  buildParticles();
  state = 'session';
  sessionStart = millis();
  hold.fill(0);
  Sound.start(SESSION_MS / SPEED / 1000, PHASE_MS / SPEED / 1000);

  // burst: every pixel pops outward from the box's centre, then drifts down to the heap
  const cx = sq.x + sq.side / 2, cy = sq.y + sq.side / 2;
  for (let i = 0; i < N; i++) {
    px[i] = ox[i];
    py[i] = oy[i];
    const dx = ox[i] - cx, dy = oy[i] - cy;
    const d = Math.hypot(dx, dy) || 1;
    const sp = 0.6 + Math.random() * 1.6;
    vx[i] = (dx / d) * sp;
    vy[i] = (dy / d) * sp;
    launch(i, 0, bx[i], by[i]);
  }
}

function sessionElapsed() {
  return (millis() - sessionStart) * SPEED;
}

// spread `hold` times over [from, from + spread]: earlier for lower `key`, plus a little chance
function staggerHolds(from, spread, key) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < N; i++) { lo = Math.min(lo, key[i]); hi = Math.max(hi, key[i]); }
  const range = hi - lo || 1;
  for (let i = 0; i < N; i++) {
    hold[i] = from + ((key[i] - lo) / range) * spread * 0.6 + Math.random() * spread * 0.4;
  }
}

function advanceAct(elapsed) {
  if (act === 0 && elapsed >= RELEASE_AT) {
    // balloons: the whole heap lets go together and drifts up into the cloud
    act = 1;
    staggerHolds(RELEASE_AT, RELEASE_SPREAD, by);
    for (let i = 0; i < N; i++) launch(i, 3, hx[i], hy[i]);
  }
  if (act === 1 && elapsed >= ASCEND_AT) {
    // finish: the cloud rises into the top heap, highest pixels first
    act = 2;
    staggerHolds(ASCEND_AT, ASCEND_SPREAD, hy);
    for (let i = 0; i < N; i++) launch(i, 1, tx[i], ty[i]);
  }
}

// after a resize mid-session: put every pixel where the schedule says it should be
function snapToSchedule(elapsed) {
  act = elapsed < RELEASE_AT ? 0 : elapsed < ASCEND_AT ? 1 : 2;
  hold.fill(0);
  for (let i = 0; i < N; i++) {
    const x = act === 0 ? bx[i] : act === 1 ? hx[i] : tx[i];
    const y = act === 0 ? by[i] : act === 1 ? hy[i] : ty[i];
    px[i] = gx[i] = x;
    py[i] = gy[i] = y;
    vx[i] = vy[i] = 0;
    flying[i] = act === 1 ? 1 : 0;
    kind[i] = act === 1 ? 3 : 1;
  }
}

function startPour() {
  state = 'pour';
  pourStart = millis();
  hold.fill(0);
  Sound.stop();

  // the pixels nearest the box leave first and fill it from the bottom row up
  pourOrder = Int32Array.from([...Array(N).keys()]);
  const rnd = new Float32Array(N).map(() => Math.random());
  pourOrder.sort((a, b) => py[b] - py[a] || rnd[a] - rnd[b]);

  const cellsOrder = [...Array(N).keys()].map((i) => ({ x: ox[i], y: oy[i], r: Math.random() }));
  cellsOrder.sort((a, b) => b.y - a.y || a.r - b.r);
  pourGX = Float32Array.from(cellsOrder, (c) => c.x);
  pourGY = Float32Array.from(cellsOrder, (c) => c.y);
  nextPour = 0;
}

function launchPours() {
  const t = millis() - pourStart;
  while (nextPour < N && (nextPour / N) * POUR_STAGGER <= t) {
    const i = pourOrder[nextPour];
    launch(i, 2, pourGX[nextPour], pourGY[nextPour]);
    nextPour++;
  }
}

// steering: ease toward the goal, sway gently, slide around obstacles
function stepParticles(f, elapsed) {
  const t = millis();
  let settled = 0;

  for (let i = 0; i < N; i++) {
    if (!flying[i]) { settled++; continue; }
    let k = kind[i];
    if (elapsed < hold[i]) {
      // waiting for its turn: heap pixels stay put, cloud pixels keep drifting
      if (k === 1) k = 3;
      else continue;
    }

    let gX = gx[i], gY = gy[i];
    if (k === 3) {
      // drifting in the cloud: the goal itself wanders slowly around the pixel's home
      gX = hx[i] + WANDER * Math.sin(t * wf1[i] + wp1[i]);
      gY = hy[i] + WANDER * 0.6 * Math.sin(t * wf2[i] + wp2[i]);
    }
    const dx = gX - px[i], dy = gY - py[i];
    const dist = Math.hypot(dx, dy);

    if (k !== 3 && dist < 0.5 && vx[i] * vx[i] + vy[i] * vy[i] < 0.04) {
      px[i] = gX; py[i] = gY;
      vx[i] = vy[i] = 0;
      flying[i] = 0;
      settled++;
      continue;
    }

    const near = Math.min(1, dist / SLOW[k]);
    const maxv = VARIES[k] ? MAXV[k] * spd[i] : MAXV[k];
    const sp = maxv * near;
    let dvx = dist > 0 ? (dx / dist) * sp : 0;
    let dvy = dist > 0 ? (dy / dist) * sp : 0;

    // drifting sway, fading out as the pixel arrives
    const ph = i * 0.37;
    dvx += Math.sin(py[i] * 0.012 + t * 0.0004 + ph) * FLOW[k] * near;
    dvy += Math.cos(px[i] * 0.010 + t * 0.0003 + ph) * FLOW[k] * 0.5 * near;

    // obstacles: cancel the part of the motion heading into one and turn it into a slide
    // along its face; fades out right at the goal so pixels can settle next to a box
    const aw = Math.min(1, Math.max(0, (dist - 8) / 40));
    const mask = MASK[k];
    for (let o = 0; o < obstacles.length; o++) {
      if (!(mask & (1 << o))) continue;
      const ob = obstacles[o];
      const qx = Math.min(Math.max(px[i], ob.x0), ob.x1);
      const qy = Math.min(Math.max(py[i], ob.y0), ob.y1);
      let nx = px[i] - qx, ny = py[i] - qy;
      let d = Math.hypot(nx, ny);
      const inside = px[i] > ob.x0 && px[i] < ob.x1 && py[i] > ob.y0 && py[i] < ob.y1;

      if (d === 0 && !inside) {
        // resting exactly on a face (where the hard boundary leaves it): use that face's normal
        const sx = px[i] <= ob.x0 ? -1 : px[i] >= ob.x1 ? 1 : 0;
        const sy = py[i] <= ob.y0 ? -1 : py[i] >= ob.y1 ? 1 : 0;
        d = 1e-3;
        const len = Math.hypot(sx, sy) || 1;
        nx = (sx / len) * d; // scaled so the normalising divide below gives a unit normal
        ny = (sy / len) * d;
      }

      if (inside) {
        // inside (only ever by a pixel or two): step back out through the nearest face
        const l = px[i] - ob.x0, r = ob.x1 - px[i], u = py[i] - ob.y0, b = ob.y1 - py[i];
        const m = Math.min(l, r, u, b);
        if (m === l) { px[i] = ob.x0; vx[i] = Math.min(vx[i], 0); }
        else if (m === r) { px[i] = ob.x1; vx[i] = Math.max(vx[i], 0); }
        else if (m === u) { py[i] = ob.y0; vy[i] = Math.min(vy[i], 0); }
        else { py[i] = ob.y1; vy[i] = Math.max(vy[i], 0); }
        continue;
      }
      if (d >= AVOID_R) continue;

      // goal sits near this obstacle (a heap slot or cloud spot beside a box): no soft
      // push, or the pixel would hover short of it; and once the pixel is no closer to the
      // obstacle than its goal, let it come straight in. The hard boundary still holds.
      const gqx = Math.min(Math.max(gX, ob.x0), ob.x1);
      const gqy = Math.min(Math.max(gY, ob.y0), ob.y1);
      const dg = Math.hypot(gX - gqx, gY - gqy);
      const goalNear = dg < AVOID_R;
      if (goalNear && d >= dg) continue;

      nx /= d; ny /= d;
      const near1 = 1 - d / AVOID_R;
      const w = near1 * aw;
      const into = dvx * nx + dvy * ny;
      // soft cushion pushing away from the face (added after measuring `into`,
      // so a pixel held off the face still gets its sideways slide)
      if (!goalNear) {
        dvx += nx * near1 * near1 * REPEL * maxv * aw;
        dvy += ny * near1 * near1 * REPEL * maxv * aw;
      }
      if (into < 0) {
        dvx -= nx * into * w;
        dvy -= ny * into * w;
        // slide around whichever end of this face gives the shorter route to the goal
        // (stable: moving toward the chosen end only makes it shorter)
        const ttx = -ny, tty = nx;
        let sdx = 0, sdy = 0;
        if (Math.abs(ny) >= Math.abs(nx)) {
          const viaL = (px[i] - ob.x0) + Math.abs(gX - ob.x0);
          const viaR = (ob.x1 - px[i]) + Math.abs(gX - ob.x1);
          sdx = viaL < viaR ? -1 : viaL > viaR ? 1 : (i & 1 ? 1 : -1);
        } else {
          const viaU = (py[i] - ob.y0) + Math.abs(gY - ob.y0);
          const viaD = (ob.y1 - py[i]) + Math.abs(gY - ob.y1);
          sdy = viaU < viaD ? -1 : viaU > viaD ? 1 : (i & 1 ? 1 : -1);
        }
        const sg = Math.sign(sdx * ttx + sdy * tty) * -into * w;
        dvx += ttx * sg;
        dvy += tty * sg;
      }
    }

    vx[i] += (dvx - vx[i]) * STEER[k] * f;
    vy[i] += (dvy - vy[i]) * STEER[k] * f;
    px[i] += vx[i] * f;
    py[i] += vy[i] * f;

    // hard boundary after moving, so no frame ever shows a pixel inside an obstacle
    for (let o = 0; o < obstacles.length; o++) {
      if (!(mask & (1 << o))) continue;
      const ob = obstacles[o];
      if (px[i] <= ob.x0 || px[i] >= ob.x1 || py[i] <= ob.y0 || py[i] >= ob.y1) continue;
      const l = px[i] - ob.x0, r = ob.x1 - px[i], u = py[i] - ob.y0, b = ob.y1 - py[i];
      const m = Math.min(l, r, u, b);
      if (m === l) { px[i] = ob.x0; vx[i] = Math.min(vx[i], 0); }
      else if (m === r) { px[i] = ob.x1; vx[i] = Math.max(vx[i], 0); }
      else if (m === u) { py[i] = ob.y0; vy[i] = Math.min(vy[i], 0); }
      else { py[i] = ob.y1; vy[i] = Math.max(vy[i], 0); }
    }
  }
  return settled;
}

// ---------------------------------------------------------------- drawing

function ripple(x0, y0, dx, z, band) {
  const v = noise((x0 / CELL) * NOISE_SCALE + dx, (y0 / CELL) * NOISE_SCALE, z);
  return v <= WHITE_START ? 0 : Math.min(1, (v - WHITE_START) / band);
}

function draw() {
  background(255);
  const f = Math.min(3, deltaTime / (1000 / 60));
  let elapsed = 0;

  if (state === 'session') {
    elapsed = sessionElapsed();
    if (elapsed >= SESSION_MS) startPour();
    else advanceAct(elapsed);
  }

  if (state === 'idle') {
    drawBlock();
    drawFullBorder();
  } else {
    if (state === 'pour') launchPours();
    const settled = stepParticles(f, state === 'pour' ? Infinity : elapsed);
    drawParticles();

    if (state === 'session') {
      drawProgress(elapsed);
    } else {
      drawFullBorder();
      const done = nextPour >= N && settled === N;
      if (done || millis() - pourStart > POUR_TIMEOUT) state = 'idle';
    }
  }

  drawCorners();
  updateCursor();
}

function drawBlock() {
  const ctx = drawingContext;
  const t = millis();
  const dx = t * DRIFT, z = t * EVOLVE;
  const band = WHITE_FULL - WHITE_START;

  // raw canvas calls below; save/restore so p5's cached fill colour stays valid
  ctx.save();
  ctx.fillStyle = '#000';
  ctx.fillRect(block.x, block.y, block.side, block.side);

  // white squares grow from each cell's centre as the noise value rises,
  // capped at the cell size so they never overlap a neighbour
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  for (let r = 0; r < cols; r++) {
    const y0 = block.y + r * CELL;
    for (let c = 0; c < cols; c++) {
      const x0 = block.x + c * CELL;
      const k = ripple(x0, y0, dx, z, band);
      if (k === 0) continue;
      const s = CELL * k;
      ctx.rect(x0 + (CELL - s) / 2, y0 + (CELL - s) / 2, s, s);
    }
  }
  ctx.fill();
  ctx.restore();
}

// each pixel is a black square carrying the same white ripple as the block,
// sampled where it is now, so the heaps read as pieces of the same surface
function drawParticles() {
  const ctx = drawingContext;
  const t = millis();
  const dx = t * DRIFT, z = t * EVOLVE;
  const band = WHITE_FULL - WHITE_START;
  const half = CELL / 2;
  const parity = frameCount & 1;

  ctx.save();
  ctx.fillStyle = '#000';
  ctx.beginPath();
  for (let i = 0; i < N; i++) {
    ctx.rect(px[i] - half, py[i] - half, CELL, CELL);
  }
  ctx.fill();

  ctx.fillStyle = '#fff';
  ctx.beginPath();
  for (let i = 0; i < N; i++) {
    const x0 = px[i] - half, y0 = py[i] - half;
    // resting pixels refresh their ripple every other frame; moving ones every frame
    if (flying[i] || (i & 1) === parity) rippleK[i] = ripple(x0, y0, dx, z, band);
    const k = rippleK[i];
    if (k === 0) continue;
    const s = CELL * k;
    ctx.rect(x0 + (CELL - s) / 2, y0 + (CELL - s) / 2, s, s);
  }
  ctx.fill();
  ctx.restore();
}

function corners() {
  const { x, y, side } = sq;
  return {
    bl: [x, y + side],
    tl: [x, y],
    tr: [x + side, y],
    br: [x + side, y + side],
  };
}

function drawFullBorder() {
  noFill();
  stroke(0);
  strokeWeight(BORDER);
  rect(sq.x, sq.y, sq.side, sq.side);
}

// gentle ease-in-out: near-linear through the middle, soft start and finish
function easeInOutSine(t) {
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

function drawProgress(elapsed) {
  const k = corners();
  const sides = [
    [k.bl, k.tl],
    [k.tl, k.tr],
    [k.tr, k.br],
    [k.br, k.bl],
  ];

  // even cycles draw the black border; odd cycles unwind it with white
  const cycle = Math.floor(elapsed / CYCLE_MS);
  const winding = cycle % 2 === 0;
  const cyclePos = elapsed % CYCLE_MS;
  const phase = Math.floor(cyclePos / PHASE_MS);
  const t = easeInOutSine((cyclePos % PHASE_MS) / PHASE_MS);

  strokeCap(SQUARE);

  if (!winding) {
    // start from the full black border left by the previous cycle
    stroke(0);
    strokeWeight(BORDER);
    noFill();
    rect(sq.x, sq.y, sq.side, sq.side);
  }

  stroke(winding ? 0 : 255);
  // white is 1px wider so antialiased black edges are fully erased
  strokeWeight(winding ? BORDER : BORDER + 1);

  for (let s = 0; s < phase; s++) {
    const [a, b] = sides[s];
    line(a[0], a[1], b[0], b[1]);
  }

  if (t > 0) {
    const [a, b] = sides[phase];
    line(a[0], a[1], lerp(a[0], b[0], t), lerp(a[1], b[1], t));
  }
}

function drawCorners() {
  noStroke();
  fill(0);
  const k = corners();
  for (const p of [k.bl, k.tl, k.tr, k.br]) ellipse(p[0], p[1], DOT, DOT);
}

// ---------------------------------------------------------------- input

function insideSquare(x, y) {
  return x >= sq.x && x <= sq.x + sq.side && y >= sq.y && y <= sq.y + sq.side;
}

function updateCursor() {
  const tappable = state !== 'pour' && insideSquare(mouseX, mouseY);
  cursor(tappable ? HAND : ARROW);
}

function onPointerDown(e) {
  const rect = e.target.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  if (!insideSquare(x, y)) return;

  e.preventDefault();
  Sound.unlock();
  if (state === 'idle') startSession();
  else if (state === 'session') startPour(); // stop: pixels pour home, then reset
}
