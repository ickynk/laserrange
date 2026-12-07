import test from "node:test";
import assert from "node:assert/strict";
import { LaserDetector, chooseReference } from "../public/core/detector.js";
import { motionProfile, referenceSpan } from "../public/core/motion-guard.js";
import { laserStrengthFloor } from "../public/core/response-calibration.js";

// Real processing size, so size/shape limits match the phone.
const W = 480,
  H = 270;
const BACKGROUND = [60, 70, 90]; // cool range backdrop: negative red chroma
const CARDBOARD = [200, 150, 110]; // warm target after phone color processing
const ORANGE_RED = [230, 90, 80]; // strongly red projected content
const LASER_RED = [220, 40, 40]; // a large projected object as red as a laser
const base = new Uint8ClampedArray(W * H * 4);
for (let i = 0; i < base.length; i += 4) base.set([...BACKGROUND, 255], i);

let seed = 7;
const random = () =>
  (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
function scene({
  targets = [],
  dots = [],
  noise = 0,
  camera = false,
  dotColor = [255, 40, 40],
} = {}) {
  const d = new Uint8ClampedArray(base);
  for (const { x, y, w, h, color = CARDBOARD, fringe } of targets) {
    // Camera-only color fringe on the leading edge of fast-moving bright
    // content (e.g. DLP color breakup); the projector never drew it.
    if (camera && fringe)
      for (let yy = Math.round(y); yy < Math.round(y + h); yy++)
        for (let xx = Math.round(x + w); xx < Math.round(x + w + 4); xx++)
          if (xx >= 0 && xx < W && yy >= 0 && yy < H)
            d.set(fringe, (yy * W + xx) * 4);
    for (let yy = Math.round(y); yy < Math.round(y + h); yy++)
      for (let xx = Math.round(x); xx < Math.round(x + w); xx++)
        if (xx >= 0 && xx < W && yy >= 0 && yy < H)
          d.set(color, (yy * W + xx) * 4);
  }
  for (const [x, y] of dots)
    for (let yy = y; yy < y + 3; yy++)
      for (let xx = x; xx < x + 3; xx++) d.set(dotColor, (yy * W + xx) * 4);
  if (noise)
    for (let i = 0; i < d.length; i += 4)
      for (let c = 0; c < 3; c++) d[i + c] += (random() - 0.5) * 2 * noise;
  return d;
}
// Back-and-forth travel, as the range moves targets along their paths.
const pingPong = (t, speed, span) => {
  const s = ((t * speed) / 1000) % (2 * span);
  return s < span ? s : 2 * span - s;
};

// Simulates the live pipeline: the host renders source frames at ~11 Hz and
// they reach the phone after network delay; the camera sees the projected
// scene after display + capture latency, i.e. BETWEEN source frames. Each
// published hit is classified against the pulses actually shown.
function run({
  motion,
  layout,
  pulses = [],
  duration = 4000,
  network = 40,
  display = 80,
  cameraEvery = 33,
  cameraNoise = 0,
  sourceNoise = 0,
  threshold = 37,
  chromaFloor = 0,
  dotColor,
}) {
  seed = 7;
  const d = new LaserDetector(W, H);
  d.threshold = threshold;
  const sources = [];
  for (let t = 0; t <= duration; t += 90)
    sources.push({
      time: t,
      data: scene({ targets: layout(t), noise: sourceNoise }),
    });
  const hits = [],
    shown = [];
  for (let t = 300; t <= duration; t += cameraEvery) {
    const at = t - display;
    const dots = pulses
      .filter((p) => Math.abs(p.at - at) < cameraEvery / 2)
      .map((p) => {
        const xy = p.dot(at, layout);
        shown.push({ xy, t });
        return xy;
      });
    const camera = scene({
      targets: layout(at),
      dots,
      noise: cameraNoise,
      camera: true,
      dotColor,
    });
    const history = sources.filter((s) => s.time + network <= t).slice(-20);
    const ref = chooseReference(camera, history, t);
    for (const hit of d.detect(camera, ref?.data, t, {
      temporalOnly: !ref,
      history,
      motion,
      defer: true,
      chromaFloor,
    }))
      hits.push({ ...hit, releasedAt: t });
  }
  // Flush anything still waiting for a later source frame.
  hits.push(
    ...d.detect(scene({ targets: layout(duration) }), null, duration + 1000, {
      temporalOnly: true,
      history: sources,
      motion,
      defer: true,
    }),
  );
  const found = new Set(),
    holds = [];
  let falseShots = 0;
  for (const h of hits) {
    const k = shown.findIndex(
      (s, i) =>
        !found.has(i) &&
        Math.abs(h.x * (W - 1) - s.xy[0] - 1) <= 3 &&
        Math.abs(h.y * (H - 1) - s.xy[1] - 1) <= 3 &&
        Math.abs(h.time - s.t) <= 50,
    );
    if (k >= 0) {
      found.add(k);
      holds.push(h.releasedAt - h.time);
    } else falseShots++;
  }
  return {
    hits,
    falseShots,
    missed: shown.length - found.size,
    holds,
    reasons: d.reasons,
  };
}

// Small (distant) targets moving independently, as in a moving-target drill.
const drill = (speed, color) => (t) => [
  { x: 20 + pingPong(t, speed, 400), y: 100, w: 12, h: 14, color },
  { x: 300, y: 30 + pingPong(t, speed * 0.4, 180), w: 14, h: 12, color },
  { x: 120 + pingPong(t, speed * 0.7, 300), y: 200, w: 8, h: 10, color },
];
// The whole scene shifting together, as during camera-path travel, with a
// large object as saturated as the laser itself.
const pan = (speed, color) => (t) => {
  const o = pingPong(t, speed, 200);
  return [
    { x: 40 + o, y: 60, w: 14, h: 16, color },
    { x: 120 + o, y: 150, w: 10, h: 12, color },
    { x: 200 + o, y: 90, w: 12, h: 14, color },
    { x: 20 + o, y: 200, w: 60, h: 40, color: LASER_RED },
  ];
};
const drillPulses = [
  { at: 900, dot: () => [60, 40] }, // background while targets move
  { at: 1700, dot: (t, l) => [Math.round(l(t)[0].x) + 4, 105] }, // on target
  { at: 2500, dot: () => [430, 240] },
  { at: 3300, dot: (t, l) => [304, Math.round(l(t)[1].y) + 3] }, // on target
];
const panPulses = [
  { at: 900, dot: () => [400, 40] },
  { at: 1700, dot: (t, l) => [Math.round(l(t)[0].x) + 5, 65] },
  { at: 2500, dot: () => [420, 230] }, // beside the laser-red object's path
  { at: 3300, dot: (t, l) => [Math.round(l(t)[2].x) + 4, 95] },
];
const scenarios = [
  {
    name: "drill, 150 px/s, fast network",
    layout: drill(150, CARDBOARD),
    pulses: drillPulses,
    network: 10,
    display: 40,
  },
  {
    name: "drill, 600 px/s, slow network, long display lag, red targets",
    layout: drill(600, ORANGE_RED),
    pulses: drillPulses,
    network: 120,
    display: 160,
  },
  {
    name: "camera pan, 600 px/s, noisy camera and JPEG sources",
    layout: pan(600, CARDBOARD),
    pulses: panPulses,
    network: 120,
    display: 40,
    cameraNoise: 8,
    sourceNoise: 3,
  },
];

for (const s of scenarios) {
  test(`Reproduction (${s.name}): without the guard motion is reported as shots and real pulses are lost`, () => {
    const r = run({ ...s, motion: "off" });
    assert.ok(r.falseShots >= 5, `false shots: ${r.falseShots}`);
    assert.ok(r.missed >= 1, `missed: ${r.missed}`);
  });
  for (const motion of ["balanced", "strict"])
    test(`${motion} (${s.name}): no false shots, every pulse detected at its capture time`, () => {
      const r = run({ ...s, motion });
      const detail = JSON.stringify({ ...r, hits: r.hits.length });
      assert.equal(r.falseShots, 0, detail);
      assert.equal(r.missed, 0, detail);
      const rejected = Object.values(r.reasons).reduce((a, b) => a + b, 0);
      assert.ok(rejected > 0, "rejections must be reported for accountability");
    });
}

test("Laser shots in moving drills are released without waiting; waits stay bounded", () => {
  for (const s of scenarios.slice(0, 2))
    for (const motion of ["balanced", "strict"])
      for (const network of [10, 40, 120]) {
        const r = run({ ...s, motion, network });
        assert.equal(r.holds.length, 4);
        // Far more saturated than anything projected: no added delay.
        assert.deepEqual(
          r.holds,
          [0, 0, 0, 0],
          `${s.name} ${motion} ${network}`,
        );
      }
  // A projected object nearly as red as the laser requires waiting for the
  // frame the camera was showing, but only until it arrives.
  const pan = run({ ...scenarios[2], motion: "balanced", network: 40 });
  assert.equal(pan.missed, 0);
  assert.ok(Math.max(...pan.holds) <= 40 + 90 + 33, JSON.stringify(pan.holds));
});

test("Stationary scenes keep identical detections with and without the guard", () => {
  const still = () => [
    { x: 200, y: 100, w: 12, h: 14 },
    { x: 300, y: 120, w: 14, h: 12, color: ORANGE_RED },
  ];
  const pulses = [
    { at: 600, dot: () => [100, 50] },
    { at: 1000, dot: () => [204, 104] }, // on a stationary target
    { at: 1400, dot: () => [302, 123] }, // on the red target
  ];
  const off = run({ motion: "off", layout: still, pulses, duration: 2000 });
  const on = run({ motion: "balanced", layout: still, pulses, duration: 2000 });
  assert.equal(off.hits.length, 3);
  assert.equal(off.falseShots, 0);
  assert.deepEqual(
    on.hits.map(({ x, y, confidence, time }) => [x, y, confidence, time]),
    off.hits.map(({ x, y, confidence, time }) => [x, y, confidence, time]),
  );
});

test("Calibrated brightness floor rejects dim onsets and reports why", () => {
  const d = new LaserDetector(W, H);
  d.threshold = 37;
  const blank = scene();
  d.detect(blank, blank, 0);
  const dim = scene();
  for (let y = 50; y < 53; y++)
    for (let x = 50; x < 53; x++) dim.set([150, 40, 40], (y * W + x) * 4);
  assert.equal(d.detect(dim, blank, 33, { brightnessFloor: 200 }).length, 0);
  assert.equal(d.reasons["below calibrated brightness"], 1);
});

test("The guard considers every source frame in the latency span, not only the best match", () => {
  const h = [0, 90, 180, 270, 290, 400].map((time) => ({ time, data: null }));
  const span = referenceSpan(h, 300, 300);
  // 400 was rendered after capture plus the clock allowance: excluded.
  assert.deepEqual(
    span.refs.map((r) => r.time),
    [0, 90, 180, 270, 290],
  );
  assert.equal(span.bracketed, true); // 290 is within the clock allowance
  const early = referenceSpan(h.slice(0, 4), 300, 150);
  assert.deepEqual(
    early.refs.map((r) => r.time),
    [180, 270],
  );
  assert.equal(early.bracketed, false); // wait for a frame rendered at capture
  assert.equal(motionProfile("nonsense"), motionProfile("balanced"));
  assert.equal(motionProfile("off"), null);
});

test("Laser strength floor rejects faint color fringes on spinning steel at a low calibrated threshold", () => {
  // Steel plates circling like a spinning Texas star, light gray as
  // projected; the camera adds a faint red fringe on each leading edge.
  const STEEL = [190, 192, 196];
  const FRINGE = [215, 178, 178];
  const star = (t) =>
    Array.from({ length: 5 }, (_, i) => {
      const a = (t / 1000) * 6 + (i * 2 * Math.PI) / 5;
      return {
        x: 240 + Math.cos(a) * 60 - 6,
        y: 135 + Math.sin(a) * 60 - 6,
        w: 12,
        h: 12,
        color: STEEL,
        fringe: FRINGE,
      };
    });
  const pulses = [
    { at: 900, dot: () => [60, 40] },
    { at: 1700, dot: () => [400, 200] },
    {
      at: 2500,
      dot: (t, l) => [Math.round(l(t)[0].x) + 3, Math.round(l(t)[0].y) + 3],
    },
  ];
  // Calibration on a quiet camera can end at a very low threshold.
  const loose = {
    layout: star,
    pulses,
    threshold: 14,
    network: 40,
    display: 80,
  };
  const without = run({ ...loose, motion: "balanced" });
  assert.ok(without.falseShots >= 3, `false shots: ${without.falseShots}`);
  // Floor from verified pulses: 60% of the weakest laser chroma
  // ([255,40,40] reads as chroma 215 here).
  const chromaFloor = laserStrengthFloor([215, 215, 215]);
  const guarded = run({ ...loose, motion: "balanced", chromaFloor });
  const detail = JSON.stringify({ ...guarded, hits: guarded.hits.length });
  assert.equal(guarded.falseShots, 0, detail);
  assert.equal(guarded.missed, 0, detail);
  assert.ok(guarded.reasons["below calibrated laser strength"] > 0, detail);
  assert.equal(laserStrengthFloor([215, 120, 180]), 72);
  // Not clamped to the onset threshold (field report: floor 36 from a
  // threshold of 36 and weakest pulse 39 missed real hits on steel).
  assert.equal(laserStrengthFloor([39, 60, 80]), 23);
  assert.equal(laserStrengthFloor([215, 215]), 0);
});

test("Laser strength floor never rejects strikes on stationary content, however weak", () => {
  // Weak dot on light steel that is not moving (e.g. a sliding plate before
  // it is hit): chroma about 35, far below this deliberately high floor.
  const plates = () => [
    { x: 100, y: 100, w: 20, h: 40, color: [190, 192, 196] },
    { x: 300, y: 100, w: 20, h: 40, color: [190, 192, 196] },
  ];
  const pulses = [
    { at: 600, dot: () => [106, 110] },
    { at: 1200, dot: () => [306, 120] },
  ];
  const r = run({
    layout: plates,
    pulses,
    duration: 1800,
    threshold: 30,
    motion: "balanced",
    chromaFloor: 150,
    dotColor: [235, 200, 196],
  });
  const detail = JSON.stringify({ ...r, hits: r.hits.length });
  assert.equal(r.missed, 0, detail);
  assert.equal(r.falseShots, 0, detail);
});
