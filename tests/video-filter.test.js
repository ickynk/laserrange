import test from "node:test";
import assert from "node:assert/strict";
import { LaserDetector } from "../public/core/detector.js";
import { VideoPulseFilter } from "../public/core/video-filter.js";
const w = 160,
  h = 100;
function frame(color = "red", x = null, value = 100, background = 20) {
  const f = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < f.length; i += 4)
    f.set([background, background, background, 255], i);
  if (x !== null)
    for (let y = 40; y < 43; y++)
      for (let dx = 0; dx < 3; dx++)
        f[(y * w + x + dx) * 4 + (color === "red" ? 0 : 1)] = value;
  return f;
}
const hit = { x: 61 / (w - 1), y: 41 / (h - 1), confidence: "review" };
test("All video profiles publish the onset immediately with its original frame and time", () => {
  for (const color of ["red", "green"])
    for (const profile of ["balanced", "strict", "sensitive"]) {
      const filter = new VideoPulseFilter(w, h),
        options = { color, threshold: 15, profile, image: () => "onset-frame" };
      filter.process(frame(), [], 0, options);
      const result = filter.process(frame(color, 60), [hit], 100, options);
      assert.equal(result.length, 1);
      assert.equal(result[0].time, 100);
      assert.equal(result[0].image, "onset-frame");
      assert.equal(result[0].confidence, "review");
      assert.deepEqual(filter.process(frame(color, 60), [], 160, options), []);
      assert.deepEqual(filter.process(frame(), [], 220, options), []);
    }
});
test("Video rejects onset at scene cuts, frame gaps and nearby translated colors", () => {
  for (const mode of ["cut", "gap", "moving"]) {
    const filter = new VideoPulseFilter(w, h),
      opts = { color: "red", threshold: 15 };
    filter.process(frame("red", mode === "moving" ? 56 : null), [], 0, opts);
    const data = frame("red", 60, 100, mode === "cut" ? 120 : 20);
    assert.equal(
      filter.process(data, [hit], mode === "gap" ? 1000 : 20, opts).length,
      0,
      mode,
    );
    assert.equal(filter.rejected, 1);
  }
});
test("Measured brightness headroom rejects projected highlights without waiting for pulse end", () => {
  for (const value of [100, 230]) {
    const filter = new VideoPulseFilter(w, h),
      opts = { color: "red", threshold: 15, brightnessFloor: 200 };
    filter.process(frame(), [], 0, opts);
    assert.equal(
      filter.process(frame("red", 60, value), [hit], 20, opts).length,
      value === 230 ? 1 : 0,
    );
    if (value === 100)
      assert.equal(filter.reasons["below calibrated brightness"], 1);
  }
});
test("An indistinguishable unreferenced flash remains a review event, not claimed as classified", () => {
  const filter = new VideoPulseFilter(w, h),
    opts = { color: "red", threshold: 15 };
  filter.process(frame(), [], 0, opts);
  assert.equal(
    filter.process(frame("red", 60), [hit], 20, opts)[0].confidence,
    "review",
  );
  // Future persistence cannot be known at onset. No retroactive claim of rejection.
  for (const t of [40, 80, 160, 320, 640])
    assert.equal(filter.process(frame("red", 60), [], t, opts).length, 0);
});
test("Manual low threshold survives moving-background adaptation and detects a dim pulse", () => {
  for (const color of ["red", "green"]) {
    const detector = new LaserDetector(w, h);
    detector.color = color;
    detector.adapt(
      Array.from({ length: 10 }, (_, i) => frame(color, i * 5)),
      12,
    );
    assert.equal(detector.threshold, 12);
    const blank = frame();
    detector.detect(blank, blank, 0);
    assert.equal(detector.detect(frame(color, 60, 55), blank, 150).length, 1);
  }
});
test("Chroma fit explains tinted, amplified source reds without erasing an added laser", () => {
  const ref = frame(),
    camera = frame();
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const c = x % 80;
      ref[i] += c;
      camera[i] += c * 2 + 10;
    }
  const detector = new LaserDetector(w, h);
  detector.threshold = 15;
  detector.photometric(camera, ref);
  assert.ok(Math.abs(detector.gain - 2) < 0.01);
  assert.ok(Math.abs(detector.offset - 10) < 0.01);
  detector.detect(frame(), ref, 0);
  assert.equal(detector.detect(camera, ref, 150).length, 0);
  const pulse = new Uint8ClampedArray(camera);
  for (let y = 40; y < 43; y++)
    for (let x = 60; x < 63; x++) pulse[(y * w + x) * 4] += 55;
  detector.photometric(pulse, ref);
  assert.equal(detector.detect(pulse, ref, 300).length, 1);
});
