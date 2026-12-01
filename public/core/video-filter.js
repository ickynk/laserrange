import { chroma } from "./detector.js";

// Causal onset guards: accept/reject on the current frame, never wait for an
// emission to end. Camera-only colored flashes remain review-only/ambiguous.
export class VideoPulseFilter {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.reset();
  }
  reset() {
    this.previous = null;
    this.rejected = 0;
    this.reasons = {};
    this.candidates = 0;
    this.confirmed = 0;
    this.lastFrame = null;
  }
  reject(reason) {
    this.rejected++;
    this.reasons[reason] = (this.reasons[reason] || 0) + 1;
  }
  patch(frame, x, y, color, radius) {
    const values = [];
    for (let dy = -radius; dy <= radius; dy++)
      for (let dx = -radius; dx <= radius; dx++) {
        const px = Math.max(0, Math.min(this.width - 1, x + dx));
        const py = Math.max(0, Math.min(this.height - 1, y + dy));
        values.push(chroma(frame, (py * this.width + px) * 4, color));
      }
    return values;
  }
  signal(frame, p, color, threshold) {
    const values = this.patch(frame, p.x, p.y, color, p.radius);
    let count = 0,
      sx = 0,
      sy = 0;
    const size = p.radius * 2 + 1;
    for (let i = 0; i < values.length; i++) {
      if (values[i] - p.before[i] < threshold * 0.6) continue;
      count++;
      sx += (i % size) - p.radius;
      sy += Math.floor(i / size) - p.radius;
    }
    return { count, drift: count ? Math.hypot(sx / count, sy / count) : 0 };
  }
  process(
    frame,
    candidates,
    time,
    { color, threshold, profile = "balanced", brightnessFloor = 0, image } = {},
  ) {
    const strict = profile === "strict";
    const sensitive = profile === "sensitive";
    const maxGap = strict ? 250 : sensitive ? 700 : 500;
    const motionLimit = Math.max(
      2,
      this.width * (strict ? 0.006 : sensitive ? 0.016 : 0.012),
    );
    this.candidates += candidates.length;
    const previous = this.previous;
    this.previous = new Uint8ClampedArray(frame);
    const gap = this.lastFrame !== null && time - this.lastFrame > maxGap;
    this.lastFrame = time;
    if (!previous) return [];
    if (gap) {
      this.reject("frame gap");
      return [];
    }
    let changed = 0,
      total = 0;
    for (let i = 0; i < frame.length; i += 64) {
      total++;
      // Include luminance changes: a cut need not change the selected hue.
      const delta = Math.max(
        Math.abs(frame[i] - previous[i]),
        Math.abs(frame[i + 1] - previous[i + 1]),
        Math.abs(frame[i + 2] - previous[i + 2]),
      );
      if (delta > Math.max(strict ? 25 : 45, threshold)) changed++;
    }
    if (changed / total > (strict ? 0.15 : sensitive ? 0.7 : 0.45)) {
      this.reject("scene change");
      return [];
    }
    const confirmed = [];
    let snapshot;
    for (const hit of candidates.slice(0, 8)) {
      const x = Math.round(hit.x * (this.width - 1));
      const y = Math.round(hit.y * (this.height - 1));
      const radius = Math.max(4, Math.round(this.width * 0.02));
      const p = {
        x,
        y,
        radius,
        before: this.patch(previous, x, y, color, radius),
        time,
        lastFrame: time,
        hit,
      };
      const signal = this.signal(frame, p, color, threshold);
      const onset = this.patch(frame, x, y, color, radius);
      const size = radius * 2 + 1;
      const coreRadius = Math.max(2, Math.sqrt(hit.pixels || 4) / 2 + 1);
      p.core = onset.flatMap((value, i) => {
        const near =
          Math.hypot((i % size) - radius, Math.floor(i / size) - radius) <=
          coreRadius;
        const peak = value - p.before[i];
        return near && peak >= threshold * 0.6 ? [{ i, peak }] : [];
      });
      if (p.core.length < 2 || (strict && signal.drift > motionLimit)) {
        this.reject("unstable onset");
        continue;
      }
      p.peak = Math.max(...p.core.map(({ peak }) => peak));
      // Detect a colored object entering from beside the onset: its old pixels
      // fade while similarly colored new pixels appear. Do not reject a pulse
      // merely because there is red/green elsewhere in the video.
      let vacated = 0;
      for (let i = 0; i < onset.length; i++) {
        const distance = Math.hypot(
          (i % size) - radius,
          Math.floor(i / size) - radius,
        );
        if (
          distance > coreRadius &&
          p.before[i] >= threshold &&
          p.before[i] - onset[i] >= Math.max(threshold * 0.6, p.peak * 0.5)
        )
          vacated++;
      }
      if (vacated >= Math.max(2, p.core.length * 0.5)) {
        this.reject("moving background");
        continue;
      }
      // A measured ceiling is used only when all nine calibration flashes
      // demonstrated headroom over the known chart. Never invent that margin.
      let peakBrightness = 0;
      for (const { i } of p.core) {
        const px = Math.max(
          0,
          Math.min(this.width - 1, x + (i % size) - radius),
        );
        const py = Math.max(
          0,
          Math.min(this.height - 1, y + Math.floor(i / size) - radius),
        );
        peakBrightness = Math.max(
          peakBrightness,
          frame[(py * this.width + px) * 4 + (color === "green" ? 1 : 0)],
        );
      }
      if (peakBrightness < brightnessFloor) {
        this.reject("below calibrated brightness");
        continue;
      }
      // Strict tightens spatial evidence; it does not add a confirmation delay.
      if (strict && signal.count > Math.max(16, p.core.length * 2)) {
        this.reject("diffuse onset");
        continue;
      }
      snapshot ??= image?.();
      confirmed.push({ ...hit, time, image: snapshot });
      this.confirmed++;
    }
    return confirmed;
  }
}
