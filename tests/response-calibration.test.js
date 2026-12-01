import { test } from "node:test";
import assert from "node:assert/strict";
import {
  meterChart,
  exposureAdjustment,
  verifiedVideoFloor,
  measureResponse,
  responseThreshold,
} from "../public/core/response-calibration.js";
const frames = (noise = 0) =>
  Array.from({ length: 20 }, (_, f) =>
    Uint8ClampedArray.from({ length: 4096 }, (_, i) =>
      i % 4 === 3 ? 255 : 80 + (i % 4 === 0 && f % 2 ? noise : 0),
    ),
  );
test("response measures settled noise and accounts for the detector temporal gate", () => {
  const clean = measureResponse(frames(), "red");
  assert.equal(clean.noise, 0);
  assert.equal(responseThreshold([clean]), 5);
  const noisy = measureResponse(frames(6), "red");
  assert.equal(noisy.noise, 6);
  assert.equal(responseThreshold([noisy]), 15);
  assert.equal(measureResponse(frames(6), "green").noise, 6);
});
test("exposure drift and insufficient frames cannot qualify", () => {
  assert.throws(() => measureResponse(frames().slice(0, 3), "red"), /Too few/);
  const changing = frames().map((a, f) =>
    a.map((v, i) => (i % 4 === 3 ? v : v + f * 2)),
  );
  assert.throws(() => measureResponse(changing, "red"), /brightness/);
});
test("clipped images are measured and thresholds remain bounded", () => {
  const clipped = frames().map((a) => a.fill(255));
  assert.equal(measureResponse(clipped, "red").clipped, 1);
  assert.equal(responseThreshold([{ noise: 200 }]), 180);
});

test("exposure metering samples known white/black patches and selected-channel ceiling", () => {
  const width = 480,
    height = 270,
    a = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const row = Math.floor(y / (height / 4)),
        col = Math.floor(x / (width / 16));
      const v = Math.round((175 * col) / 15);
      const rgb =
        row === 3 ? [v, v, v] : [0, 0, 0].map((_, i) => (i === row ? v : 0));
      a.set([...rgb, 255], (y * width + x) * 4);
    }
  assert.deepEqual(meterChart([a, a], width, height, "red"), {
    white: 175,
    black: 0,
    ceiling: 175,
  });
});
test("metered exposure lowers/raises camera values, quantizes to capability bounds and locks settled exposure", () => {
  const supported = {
    exposureMode: ["manual", "continuous"],
    exposureTime: { min: 10, max: 1000, step: 10 },
    iso: { min: 100, max: 800, step: 100 },
  };
  const settings = { exposureMode: "continuous", exposureTime: 400, iso: 200 };
  const darker = exposureAdjustment(supported, settings, {
    white: 250,
    black: 20,
  });
  assert.equal(darker.status, "adjust");
  assert.equal(darker.patch.exposureTime, 280);
  assert.equal(darker.patch.iso, 200);
  assert.equal(darker.patch.exposureMode, "manual");
  assert.equal(
    exposureAdjustment(supported, settings, { white: 50, black: 5 }).patch
      .exposureTime,
    800,
  );
  const lock = exposureAdjustment(supported, settings, {
    white: 175,
    black: 20,
  });
  assert.equal(lock.status, "lock");
  assert.equal(lock.patch.exposureTime, 400);
  assert.equal(
    exposureAdjustment(
      supported,
      { ...settings, exposureMode: "manual" },
      { white: 175, black: 20 },
    ).status,
    "ready",
  );
  assert.equal(
    exposureAdjustment({}, settings, { white: 250, black: 20 }).status,
    "unavailable",
  );
  assert.equal(
    exposureAdjustment(supported, settings, { white: 175, black: 160 }).status,
    "contrast",
  );
  const comp = { exposureCompensation: { min: -2, max: 2, step: 0.5 } };
  assert.equal(
    exposureAdjustment(
      comp,
      { exposureCompensation: 0 },
      { white: 250, black: 0 },
    ).patch.exposureCompensation,
    -0.5,
  );
  assert.equal(
    exposureAdjustment(
      comp,
      { exposureCompensation: -2 },
      { white: 250, black: 0 },
    ).status,
    "unavailable",
  );
});
test("video brightness guard requires nine verified flashes above the measured chart, with a noise margin", () => {
  assert.equal(verifiedVideoFloor(175, Array(9).fill(225), 2), 200);
  assert.equal(verifiedVideoFloor(175, [225, 225], 2), 0);
  assert.equal(verifiedVideoFloor(175, [...Array(8).fill(225), 180], 2), 0);
  assert.equal(verifiedVideoFloor(175, Array(9).fill(225), 30), 0);
});
