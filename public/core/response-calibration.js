import { chroma } from "./detector.js";
export const responseSteps = [
  "chart-low",
  "chart-mid",
  "chart-high",
  "dark",
  "gray",
  "bright",
];
export function drawResponse(canvas, step) {
  if (!responseSteps.includes(step)) return;
  canvas.width = 960;
  canvas.height = 540;
  const c = canvas.getContext("2d");
  if (step.startsWith("chart")) {
    const level = { "chart-low": 0.25, "chart-mid": 0.55, "chart-high": 1 }[
      step
    ];
    for (let row = 0; row < 4; row++)
      for (let col = 0; col < 16; col++) {
        const v = Math.round((255 * level * col) / 15);
        const rgb =
          row === 3 ? [v, v, v] : [0, 0, 0].map((_, i) => (i === row ? v : 0));
        c.fillStyle = `rgb(${rgb.join(",")})`;
        c.fillRect(col * 60, row * 135, 60, 135);
      }
  } else {
    c.fillStyle = { dark: "#202020", gray: "#808080", bright: "#d0d0d0" }[step];
    c.fillRect(0, 0, 960, 540);
    c.strokeStyle = step === "dark" ? "#aaa" : "#333";
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(465, 270);
    c.lineTo(495, 270);
    c.moveTo(480, 255);
    c.lineTo(480, 285);
    c.stroke();
  }
}
export function measureResponse(frames, color) {
  if (frames.length < 12)
    throw Error(
      "Too few camera frames. Keep the phone foregrounded and retry.",
    );
  const noise = [],
    means = [];
  let clipped = 0,
    samples = 0;
  for (let f = 0; f < frames.length; f++) {
    let sum = 0,
      n = 0;
    for (let i = 0; i < frames[f].length; i += 64) {
      const a = frames[f];
      sum += (a[i] + a[i + 1] + a[i + 2]) / 3;
      n++;
      if (Math.max(a[i], a[i + 1], a[i + 2]) >= 250) clipped++;
      samples++;
      if (f)
        noise.push(
          Math.abs(chroma(a, i, color) - chroma(frames[f - 1], i, color)),
        );
    }
    means.push(sum / n);
  }
  noise.sort((a, b) => a - b);
  const drift = Math.max(...means) - Math.min(...means);
  if (drift > 8)
    throw Error(
      "Camera brightness is still changing. Let exposure settle, or adjust camera exposure, then retry.",
    );
  return {
    noise: noise[Math.floor(noise.length * 0.999)] || 0,
    clipped: clipped / samples,
    brightness: means.at(-1),
    drift,
  };
}
export function responseThreshold(measurements) {
  if (!measurements.length) throw Error("No response measurements.");
  // Temporal gate uses 0.6 × threshold; account for that rather than adding a
  // large fixed sensitivity penalty. Never include transitions between steps.
  return Math.max(
    5,
    Math.min(
      180,
      Math.ceil((Math.max(...measurements.map((m) => m.noise)) + 3) / 0.6),
    ),
  );
}

// Sample inside known chart patches, away from interpolation/registration edges.
// The projector stays static; exposure changes must happen in the camera track.
export function meterChart(frames, width, height, color) {
  const quantile = (a, q) => {
    a.sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(a.length * q))] || 0;
  };
  const whites = [],
    blacks = [],
    ceiling = [];
  const selected = color === "green" ? 1 : 0;
  for (const frame of frames.slice(-8)) {
    for (let y = Math.floor(height * 0.8); y < height * 0.95; y += 2) {
      for (let x = Math.floor(width * 0.95); x < width * 0.985; x++) {
        const i = (y * width + x) * 4;
        whites.push((frame[i] + frame[i + 1] + frame[i + 2]) / 3);
      }
      for (let x = Math.floor(width * 0.015); x < width * 0.045; x++) {
        const i = (y * width + x) * 4;
        blacks.push((frame[i] + frame[i + 1] + frame[i + 2]) / 3);
      }
    }
    for (let i = 0; i < frame.length; i += 16)
      ceiling.push(frame[i + selected]);
  }
  return {
    white: quantile(whites, 0.5),
    black: quantile(blacks, 0.5),
    ceiling: quantile(ceiling, 0.999),
  };
}

export function exposureAdjustment(supported, settings, meter) {
  if (
    meter.white >= 150 &&
    meter.white <= 200 &&
    meter.white - meter.black >= 25
  ) {
    if (
      settings.exposureMode !== "manual" &&
      supported.exposureMode?.includes("manual") &&
      supported.exposureTime &&
      Number.isFinite(settings.exposureTime)
    ) {
      return {
        status: "lock",
        direction: 0,
        patch: {
          exposureMode: "manual",
          exposureTime: settings.exposureTime,
          ...(supported.iso && Number.isFinite(settings.iso)
            ? { iso: settings.iso }
            : {}),
        },
      };
    }
    return { status: "ready" };
  }
  if (meter.white - meter.black < 25 && meter.white > 100)
    return { status: "contrast" };
  const ev = Math.max(
    -1,
    Math.min(1, Math.log2(175 / Math.max(1, meter.white))),
  );
  const quantize = (value, cap) => {
    const step = typeof cap.step === "number" ? cap.step : 0;
    const bounded = Math.max(cap.min, Math.min(cap.max, value));
    // Align to min, not zero; some drivers use nonzero step origins.
    return step
      ? Math.max(
          cap.min,
          Math.min(
            cap.max,
            cap.min + Math.round((bounded - cap.min) / step) * step,
          ),
        )
      : bounded;
  };
  const time = supported.exposureTime;
  if (
    supported.exposureMode?.includes("manual") &&
    time &&
    Number.isFinite(settings.exposureTime) &&
    settings.exposureTime > 0
  ) {
    const value = quantize(settings.exposureTime * 2 ** ev, time);
    if (Math.abs(value - settings.exposureTime) > 1e-6)
      return {
        status: "adjust",
        direction: Math.sign(ev),
        patch: {
          exposureMode: "manual",
          exposureTime: value,
          ...(supported.iso && Number.isFinite(settings.iso)
            ? { iso: settings.iso }
            : {}),
        },
      };
  }
  const comp = supported.exposureCompensation;
  if (
    comp &&
    Number.isFinite(settings.exposureCompensation) &&
    settings.exposureMode !== "manual"
  ) {
    const value = quantize(settings.exposureCompensation + ev, comp);
    if (Math.abs(value - settings.exposureCompensation) > 1e-6)
      return {
        status: "adjust",
        direction: Math.sign(ev),
        patch: { exposureCompensation: value },
      };
  }
  return { status: "unavailable" };
}

// Minimum laser-channel chroma for a candidate where projected content is
// moving: a fraction of the weakest verified pulse of this laser (across
// dark, gray and bright backgrounds). It is deliberately NOT raised to the
// onset threshold: on bright surfaces a real dot's absolute chroma can sit
// near the threshold even though its onset clearly exceeds it.
export const LASER_STRENGTH_FRACTION = 0.6;
export function laserStrengthFloor(chromas) {
  if (chromas.length < 3 || chromas.some((c) => !Number.isFinite(c))) return 0;
  return Math.max(
    0,
    Math.floor(Math.min(...chromas) * LASER_STRENGTH_FRACTION),
  );
}

export function verifiedVideoFloor(ceiling, peaks, noise) {
  if (
    !Number.isFinite(ceiling) ||
    peaks.length !== 9 ||
    peaks.some((p) => !Number.isFinite(p))
  )
    return 0;
  const weakest = Math.min(...peaks),
    margin = Math.max(6, noise * 2 + 3);
  return weakest > ceiling + margin ? Math.floor((ceiling + weakest) / 2) : 0;
}
