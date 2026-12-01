import test from "node:test";
import assert from "node:assert/strict";
import { LaserDetector, chooseReference } from "../public/core/detector.js";
import { VideoPulseFilter } from "../public/core/video-filter.js";
import { calculateZero } from "../public/core/zero.js";
const w = 160,
  h = 100;
function frame(x = null, y = 40, value = 220, color = "red") {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) data.set([20, 20, 20, 255], i);
  if (x !== null)
    for (let dy = 0; dy < 3; dy++)
      for (let dx = 0; dx < 3; dx++)
        data[((y + dy) * w + x + dx) * 4 + (color === "red" ? 0 : 1)] = value;
  return data;
}
test("Moving red/green emissions lasting beyond cooldown produce one initial impact each, including five-shot zero", () => {
  for (const color of ["red", "green"])
    for (const source of [true, false]) {
      const d = new LaserDetector(w, h);
      d.color = color;
      d.threshold = 37;
      const blank = frame();
      const events = [];
      d.detect(blank, source ? blank : null, 0);
      for (let shot = 0; shot < 5; shot++) {
        const start = 50 + shot * 450;
        for (let f = 0; f < 12; f++) {
          const time = start + f * 16;
          events.push(
            ...d.detect(
              frame(
                78 + Math.floor(f / 2),
                48 - Math.floor(f / 3),
                220 - f * 8,
                color,
              ),
              source ? blank : null,
              time,
            ),
          );
        }
        d.detect(blank, source ? blank : null, start + 200);
        d.detect(blank, source ? blank : null, start + 220);
        d.detect(blank, source ? blank : null, start + 240);
      }
      assert.equal(events.length, 5, `${color}/${source}`);
      for (const p of events) {
        assert.equal(p.x, 79 / (w - 1));
        assert.equal(p.y, 49 / (h - 1));
      }
      const zero = calculateZero(events);
      assert.ok(Math.abs(zero.x - (0.5 - 79 / (w - 1))) < 1e-9);
    }
});
test("A single sampled off-frame rearms immediately, even at the same location; reset releases tracks", () => {
  const d = new LaserDetector(w, h);
  d.threshold = 37;
  const blank = frame();
  d.detect(blank, blank, 0);
  assert.equal(d.detect(frame(60), blank, 20).length, 1);
  d.detect(blank, blank, 36);
  assert.equal(d.detect(frame(62), blank, 52).length, 1);
  d.detect(blank, blank, 68);
  d.detect(blank, blank, 84);
  d.detect(blank, blank, 104);
  assert.equal(d.detect(frame(62), blank, 120).length, 1);
  d.reset();
  d.detect(blank, blank, 130);
  assert.equal(d.detect(frame(62), blank, 150).length, 1);
});
test("Video follows a fading moving pulse and preserves original time, frame and position", () => {
  for (const color of ["red", "green"]) {
    const d = new LaserDetector(w, h);
    d.threshold = 37;
    d.color = color;
    const filter = new VideoPulseFilter(w, h);
    const options = {
      color,
      threshold: 37,
      maxDuration: 600,
      profile: "balanced",
      image: () => "first-impact",
    };
    const blank = frame(),
      out = [];
    for (let f = 0; f < 18; f++) {
      const time = f * 20;
      const data =
        f < 2 || f >= 13
          ? blank
          : frame(
              60 + Math.floor((f - 2) / 2),
              40 - Math.floor((f - 2) / 4),
              220 - (f - 2) * 10,
              color,
            );
      const hits = d.detect(data, null, time, { temporalOnly: true });
      out.push(...filter.process(data, hits, time, options));
    }
    assert.equal(out.length, 1, color);
    assert.equal(out[0].time, 40);
    assert.equal(out[0].x, 61 / (w - 1));
    assert.equal(out[0].image, "first-impact");
  }
});
test("Video rejects a colored object entering from nearby and does not start candidates across frame gaps", () => {
  const f = new VideoPulseFilter(w, h),
    opts = { color: "red", threshold: 37, profile: "balanced" };
  f.process(frame(56), [], 0, opts);
  const hit = { x: 61 / (w - 1), y: 41 / (h - 1), pixels: 9 };
  f.process(frame(60), [hit], 20, opts);
  assert.equal(f.process(frame(), [], 40, opts).length, 0);
  assert.equal(f.reasons["moving background"], 1);
  f.process(frame(60), [hit], 1000, opts);
  assert.equal(f.process(frame(), [], 1020, opts).length, 0);
  assert.ok(f.reasons["frame gap"]);
});

test("A fragmented spot is one event but separated simultaneous spots stay review-only", () => {
  const d = new LaserDetector(w, h),
    blank = frame();
  d.threshold = 37;
  d.detect(blank, blank, 0);
  const split = frame(60);
  // Separate two-pixel island immediately to the right of the main spot.
  for (let y = 40; y < 42; y++) split[(y * w + 64) * 4] = 180;
  const one = d.detect(split, blank, 20);
  assert.equal(one.length, 2); // centers beyond the 2.4px grouping radius stay distinct
  assert.ok(one.every((p) => p.confidence === "review"));
  const wide = 480,
    high = 270,
    b = new Uint8ClampedArray(wide * high * 4);
  for (let i = 0; i < b.length; i += 4) b.set([20, 20, 20, 255], i);
  const f = new Uint8ClampedArray(b);
  for (const x of [200, 201, 205, 206])
    for (let y = 100; y < 103; y++) f[(y * wide + x) * 4] = 220;
  const detector = new LaserDetector(wide, high);
  detector.detect(b, b, 0);
  const merged = detector.detect(f, b, 20);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].pixels, 12);
  assert.equal(merged[0].confidence, "review");
  assert.ok(Math.abs(merged[0].x - 200.5 / 479) < 1e-9);
});

test("Equal reference matches prefer newest; better image matches still beat freshness", () => {
  const blank = frame();
  assert.equal(
    chooseReference(
      blank,
      [
        { time: 100, data: blank },
        { time: 390, data: blank },
      ],
      400,
    ).time,
    390,
  );
  // Alter every sample, so the newer frame is a worse visual match.
  const changed = new Uint8ClampedArray(blank).fill(200);
  assert.equal(
    chooseReference(
      blank,
      [
        { time: 100, data: blank },
        { time: 390, data: changed },
      ],
      400,
    ).time,
    100,
  );
});

test("Source-explained impact feedback cannot hold a track lit and suppress the next pulse", () => {
  const d = new LaserDetector(w, h);
  d.threshold = 12;
  const blank = frame(),
    mark = frame(60, 40, 55),
    laser = frame(60);
  d.detect(blank, blank, 0);
  assert.equal(d.detect(laser, blank, 20).length, 1);
  for (const t of [40, 60, 80]) assert.equal(d.detect(mark, mark, t).length, 0);
  assert.equal(d.detect(laser, mark, 100).length, 1);
});

test("Fast screen-wide jumps, long streaks and disconnected tails remain one onset for red and green", () => {
  for (const color of ["red", "green"])
    for (const source of [true, false]) {
      const d = new LaserDetector(w, h);
      d.color = color;
      d.threshold = 37;
      const blank = frame(),
        ref = source ? blank : null,
        hits = [];
      d.detect(blank, ref, 0);
      const first = d.detect(frame(20, 30, 220, color), ref, 20);
      hits.push(...first);
      for (let f = 0; f < 15; f++) {
        const trail = frame(40 + f * 6, 40, 180, color);
        // A long thin streak fails the compact-spot onset shape checks.
        for (let x = 35; x < 130; x++)
          for (let y = 45; y < 47; y++)
            trail[(y * w + x) * 4 + (color === "red" ? 0 : 1)] = 160;
        hits.push(...d.detect(trail, ref, 40 + f * 20));
      }
      // A sampled off-frame is the boundary; a later flash is a new emission.
      assert.equal(hits.length, 1, `${color}/${source}`);
      d.detect(blank, ref, 340);
      hits.push(...d.detect(frame(130, 65, 150, color), ref, 360));
      assert.equal(hits.length, 2, `${color}/${source}`);
      assert.equal(hits[0].x, 21 / (w - 1));
      assert.equal(hits[0].y, 31 / (h - 1));
      for (const t of [380, 400, 420]) d.detect(blank, ref, t);
      const next = d.detect(frame(100, 20, 220, color), ref, 440);
      assert.equal(next.length, 1);
      assert.equal(next[0].x, 101 / (w - 1));
    }
});
test("An emission within the supported duration keeps its moving tail suppressed", () => {
  const d = new LaserDetector(w, h),
    blank = frame();
  d.detect(blank, blank, 0);
  assert.equal(d.detect(frame(20), blank, 20).length, 1);
  for (let t = 40; t < 1100; t += 20)
    assert.equal(d.detect(frame(20 + ((t / 20) % 100)), blank, t).length, 0);
  d.reset();
  d.detect(blank, blank, 1600);
  assert.equal(d.detect(frame(60), blank, 1620).length, 1);
});

test("Video pipeline publishes only the first flash when a pulse jumps beyond the old tracking radius", () => {
  for (const color of ["red", "green"]) {
    const d = new LaserDetector(w, h),
      filter = new VideoPulseFilter(w, h),
      out = [];
    d.color = color;
    d.threshold = 37;
    const blank = frame(),
      options = {
        color,
        threshold: 37,
        profile: "balanced",
        maxDuration: 600,
        image: () => "onset",
      };
    for (let f = 0; f < 30; f++) {
      const time = f * 20,
        data =
          f === 1
            ? frame(20, 30, 220, color)
            : f > 1 && f < 20
              ? frame(40 + f * 5, 40, 160, color)
              : blank;
      out.push(
        ...filter.process(
          data,
          d.detect(data, null, time, { temporalOnly: true }),
          time,
          options,
        ),
      );
    }
    assert.equal(out.length, 1, color);
    assert.equal(out[0].time, 20);
    assert.equal(out[0].x, 21 / (w - 1));
    assert.equal(out[0].image, "onset");
  }
});

test("100 streaking emissions at 30fps keep one onset each without losing subsequent shots", () => {
  const d = new LaserDetector(w, h),
    blank = frame();
  d.threshold = 37;
  d.detect(blank, blank, 0);
  const hits = [];
  for (let shot = 0; shot < 100; shot++) {
    const t = 33 + shot * 300;
    hits.push(...d.detect(frame(20, 30), blank, t));
    hits.push(...d.detect(frame(70, 40), blank, t + 33));
    hits.push(...d.detect(frame(130, 60), blank, t + 66));
    for (const delta of [99, 132, 165]) d.detect(blank, blank, t + delta);
  }
  assert.equal(hits.length, 100);
  assert.ok(
    hits.every((hit) => hit.x === 21 / (w - 1) && hit.y === 31 / (h - 1)),
  );
});

test("Persistent unrelated camera color cannot permanently latch detection", () => {
  const d = new LaserDetector(w, h),
    blank = frame();
  d.detect(blank, null, 0);
  assert.equal(d.detect(frame(20), null, 20).length, 1);
  for (let t = 40; t <= 1300; t += 20) d.detect(frame(100), null, t);
  const both = frame(100);
  const shot = frame(30);
  for (let y = 40; y < 43; y++)
    for (let x = 30; x < 33; x++) both[(y * w + x) * 4] = shot[(y * w + x) * 4];
  assert.equal(d.detect(both, null, 1340).length, 1);
});

// The old 40 ms/two-dark-frame gate lost these perfectly sampled events.
test("100 sampled rapid onsets at 30/60 fps have no cooldown in the complete video pipeline", () => {
  for (const fps of [30, 60])
    for (const color of ["red", "green"]) {
      const d = new LaserDetector(w, h),
        filter = new VideoPulseFilter(w, h),
        blank = frame();
      d.color = color;
      d.threshold = 37;
      const opts = {
        color,
        threshold: 37,
        profile: "balanced",
        image: () => "onset",
      };
      d.detect(blank, null, 0);
      filter.process(blank, [], 0, opts);
      let count = 0;
      for (let i = 0; i < 100; i++) {
        const t = ((1 + i * 3) * 1000) / fps;
        const on = frame(60, 40, 220, color),
          tail = frame(100, 40, 150, color);
        const hits = filter.process(on, d.detect(on, null, t), t, opts);
        assert.equal(hits.length, 1, `${fps}/${color}/${i}`); // same-frame output
        assert.equal(hits[0].time, t);
        count += hits.length;
        const t2 = t + 1000 / fps;
        assert.equal(
          filter.process(tail, d.detect(tail, null, t2), t2, opts).length,
          0,
        );
        const t3 = t + 2000 / fps;
        assert.equal(
          filter.process(blank, d.detect(blank, null, t3), t3, opts).length,
          0,
        );
      }
      assert.equal(count, 100);
    }
});

test("An unrelated persistent patch never blocks a distant onset, without a timeout reset", () => {
  const d = new LaserDetector(w, h),
    blank = frame();
  d.threshold = 37;
  d.detect(blank, null, 0);
  for (let i = 0; i < 200; i++) {
    const bg = frame(100),
      data = new Uint8ClampedArray(bg);
    const t = 20 + i * 40;
    d.detect(bg, null, t);
    for (let y = 40; y < 43; y++)
      for (let x = 20; x < 23; x++) data[(y * w + x) * 4] = 220;
    assert.equal(d.detect(data, null, t + 20).length, 1, `cycle ${i}`);
  }
});
