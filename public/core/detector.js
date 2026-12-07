import { advancePulse } from "./pulse-track.js";
import {
  motionProfile,
  referenceSpan,
  localCeiling,
  sceneCeiling,
  sceneMoving,
  sourceMoving,
} from "./motion-guard.js";
// Pure image-processing core. RGB values are 0–255; coordinates are normalized.
export function chroma(data, i, color) {
  return color === "green"
    ? data[i + 1] - Math.max(data[i], data[i + 2])
    : data[i] - Math.max(data[i + 1], data[i + 2]);
}
export class LaserDetector {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.threshold = 55;
    this.brightness = 40;
    this.color = "red";
    this.reset();
  }
  reset() {
    this.tracks = [];
    this.pending = [];
    this.reasons = {};
    // Laser-channel chroma seen on moving-scene rejections and on published
    // shots, so the laser strength floor can be checked against real data.
    this.strength = { rejectedMax: null, shotMin: null };
    this.previous = null;
    this.lastShot = -Infinity;
    this.lastFrame = null;
    this.suppressed = 0;
    this.background = null;
    this.gain = 1;
    this.offset = 0;
  }
  calibrate(frames, color = "red") {
    if (frames.length < 10)
      throw Error("Not enough baseline frames. Keep the camera running.");
    this.color = color;
    const values = [];
    for (let f = 1; f < frames.length; f++)
      for (let i = 0; i < frames[f].length; i += 32)
        values.push(
          Math.abs(
            chroma(frames[f], i, color) - chroma(frames[f - 1], i, color),
          ),
        );
    values.sort((a, b) => a - b);
    this.threshold = Math.max(
      15,
      Math.min(160, (values[Math.floor(values.length * 0.999)] || 0) + 12),
    );
    this.tracks = [];
    this.pending = [];
    this.previous = null;
    this.lastFrame = null;
    return this.threshold;
  }
  // Keep automatically measured sensitivity within the threshold proven by
  // the user's pulse check. Motion must not make a validated laser invisible.
  adapt(frames, validatedThreshold) {
    if (frames.length < 10) throw Error("Not enough adaptation frames.");
    this.tracks = [];
    this.pending = [];
    // Scene motion is not sensor noise. Keep the user's qualified threshold.
    this.lastFrame = null;
    this.threshold = validatedThreshold;
    this.previous = new Uint8ClampedArray(frames.at(-1));
    return this.threshold;
  }
  // Robust chroma fit compensates projector/camera color gain and ambient tint.
  // Sparse laser pixels and clipped highlights must not drive the fit.
  photometric(camera, reference) {
    const samples = [];
    for (let i = 0; i < camera.length; i += 256)
      samples.push([
        chroma(reference, i, this.color),
        chroma(camera, i, this.color),
      ]);
    const fit = (points) => {
      const n = points.length;
      if (!n) return;
      const mx = points.reduce((sum, p) => sum + p[0], 0) / n;
      const my = points.reduce((sum, p) => sum + p[1], 0) / n;
      let variance = 0,
        covariance = 0;
      for (const [x, y] of points) {
        variance += (x - mx) ** 2;
        covariance += (x - mx) * (y - my);
      }
      const gain =
        variance / n > 25
          ? Math.max(0.25, Math.min(4, covariance / variance))
          : 1;
      return { gain, offset: my - gain * mx };
    };
    let response = fit(samples);
    if (!response) return;
    const residuals = samples
      .map(([x, y]) => Math.abs(y - response.gain * x - response.offset))
      .sort((a, b) => a - b);
    const limit = Math.max(5, residuals[Math.floor(residuals.length * 0.8)]);
    response =
      fit(
        samples.filter(
          ([x, y]) =>
            Math.abs(y - response.gain * x - response.offset) <= limit,
        ),
      ) || response;
    this.gain = response.gain;
    this.offset = response.offset;
  }
  // `reference` is the chosen source frame's pixels. Passing `history` (the
  // phone's time-stamped source frames, host clock) enables the moving-scene
  // guard's check against every frame the camera could be showing.
  detect(
    frame,
    reference,
    time,
    {
      temporalOnly = false,
      history = null,
      motion = "off",
      defer = false,
      brightnessFloor = 0,
      chromaFloor = 0,
    } = {},
  ) {
    const { width: w, height: h } = this;
    const profile = motionProfile(motion);
    const released = this.#resolve(history, time);
    if (released.length) this.lastShot = time;
    if (
      !this.previous ||
      (this.lastFrame !== null && time - this.lastFrame > 750)
    ) {
      this.tracks = [];
      this.lastFrame = time;
      this.previous = new Uint8ClampedArray(frame);
      return released;
    }
    this.lastFrame = time;
    // Without the guard (or without a source history) only the chosen frame
    // is known, exactly as before.
    const window =
      profile && history && reference && !temporalOnly
        ? referenceSpan(history, time, profile.span)
        : { refs: [], bracketed: true };
    // While the projection moves, a guarded track may only follow content
    // more saturated than anything projected: after an emission ends, its
    // track could otherwise jump onto a moving target and swallow the next
    // shot as its "continuation". Re-evaluated every frame; while nothing
    // moves, tracks behave exactly as without the guard.
    const selectedChannel = this.color === "red" ? 0 : 1;
    const sceneFloor =
      profile &&
      window.refs.length >= 2 &&
      sceneMoving(window.refs, selectedChannel, this.threshold, this.gain)
        ? this.gain *
            Math.max(
              ...window.refs.map((r) => sceneCeiling(r, selectedChannel)),
            ) +
          this.offset +
          this.threshold * 0.5
        : -Infinity;
    for (const track of this.tracks)
      if (track.base !== undefined)
        track.floor = Math.max(track.base, sceneFloor);
    // Track only the foreground belonging to each emission. A measured off
    // frame releases it immediately: no time-based cooldown or dark-frame quota.
    const continuations = [];
    this.tracks = this.tracks.filter((track) => {
      if (track.rejected) return false;
      const footprint = advancePulse(
        frame,
        this.previous,
        track,
        w,
        h,
        this.color,
        this.threshold,
        {
          reference: temporalOnly ? null : reference,
          gain: this.gain,
          offset: this.offset,
        },
      );
      if (!footprint) return false;
      for (const blob of footprint) blob.track = track;
      continuations.push(...footprint);
      return true;
    });
    const before = this.previous;
    const mask = new Uint8Array(w * h),
      selected = this.color === "red" ? 0 : 1;
    for (let y = 2; y < h - 2; y++)
      for (let x = 2; x < w - 2; x++) {
        const p = y * w + x,
          i = p * 4,
          c = chroma(frame, i, this.color);
        if (frame[i + selected] < this.brightness || c < this.threshold)
          continue;
        const rise = c - chroma(this.previous, i, this.color);
        if (rise < this.threshold * 0.6) continue;
        if (reference && !temporalOnly) {
          let expected = -255;
          // Registration tolerance: projected highlights near the pixel count as explained.
          for (let dy = -2; dy <= 2; dy++)
            for (let dx = -2; dx <= 2; dx++)
              expected = Math.max(
                expected,
                chroma(reference, ((y + dy) * w + x + dx) * 4, this.color),
              );
          if (c - (this.gain * expected + this.offset) < this.threshold)
            continue;
        }
        mask[p] = 1;
      }

    const components = [];
    for (let p = 0; p < mask.length; p++)
      if (mask[p]) {
        const stack = [p],
          members = [];
        mask[p] = 0;
        let count = 0,
          sx = 0,
          sy = 0,
          peakBrightness = 0,
          minX = w,
          maxX = 0,
          minY = h,
          maxY = 0;
        while (stack.length) {
          const q = stack.pop(),
            x = q % w,
            y = Math.floor(q / w);
          count++;
          members.push(q);
          peakBrightness = Math.max(peakBrightness, frame[q * 4 + selected]);
          sx += x;
          sy += y;
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
          for (const n of [q - 1, q + 1, q - w, q + w])
            if (
              n >= 0 &&
              n < mask.length &&
              mask[n] &&
              Math.abs((n % w) - x) <= 1
            ) {
              mask[n] = 0;
              stack.push(n);
            }
        }
        const bw = maxX - minX + 1,
          bh = maxY - minY + 1;
        if (
          count >= 2 &&
          count <= Math.max(50, w * h * 0.0015) &&
          bw <= w * 0.04 &&
          bh <= h * 0.06 &&
          count / (bw * bh) > 0.25
        )
          components.push({
            x: sx / count / (w - 1),
            y: sy / count / (h - 1),
            pixels: count,
            peakBrightness,
            members,
            box: { minX, maxX, minY, maxY },
          });
      }
    // Camera sampling can split one tiny spot into several disconnected islands.
    // Consolidate only a tight footprint; widely separated simultaneous blobs
    // remain separate review events. Anchor to the largest island, not its tail.
    const islands = components.sort((a, b) => b.pixels - a.pixels);
    const grouped = [];
    for (const p of islands) {
      const neighbor = grouped.find(
        (q) =>
          Math.hypot((q.x - p.x) * (w - 1), (q.y - p.y) * (h - 1)) <=
          Math.max(2, w * 0.015),
      );
      if (neighbor) {
        neighbor.pixels += p.pixels;
        neighbor.islands++;
        neighbor.peakBrightness = Math.max(
          neighbor.peakBrightness,
          p.peakBrightness,
        );
        neighbor.members.push(...p.members);
        const a = neighbor.box,
          b = p.box;
        neighbor.box = {
          minX: Math.min(a.minX, b.minX),
          maxX: Math.max(a.maxX, b.maxX),
          minY: Math.min(a.minY, b.minY),
          maxY: Math.max(a.maxY, b.maxY),
        };
      } else grouped.push({ ...p, members: [...p.members], islands: 1 });
    }
    this.suppressed += components.length - grouped.length;
    const fresh = grouped.filter((p) => {
      const x = p.x * (w - 1),
        y = p.y * (h - 1);
      p.peakChroma = Math.max(
        ...p.members.map((q) => chroma(frame, q * 4, this.color)),
      );
      const continuing = continuations.some(
        (b) =>
          x >= b.minX - 2 &&
          x <= b.maxX + 2 &&
          y >= b.minY - 2 &&
          y <= b.maxY + 2 &&
          // An unverified track (moving projected content awaiting or
          // failing the guard) cannot claim a much more saturated onset:
          // that is a laser landing on the moving object, not its edge.
          !(
            b.track.jump === false &&
            p.peakChroma > b.track.peakChroma + this.threshold
          ),
      );
      if (continuing) this.suppressed++;
      return !continuing && p.pixels <= Math.max(50, w * h * 0.0015);
    });
    // Every onset is tracked so a continuing emission is not counted twice.
    // Tracks of onsets the motion guard rejects are dropped (see reject).
    for (const p of fresh.slice(0, 8)) {
      p.track = {
        before: new Uint8ClampedArray(before),
        x: p.x * (w - 1),
        y: p.y * (h - 1),
        peakChroma: p.peakChroma,
        base: profile ? p.peakChroma * 0.5 : undefined,
        floor: profile ? Math.max(p.peakChroma * 0.5, sceneFloor) : undefined,
        // With the guard on, long jumps are earned by being published.
        jump: !profile,
      };
      this.tracks.push(p.track);
    }
    this.tracks = this.tracks.slice(-8);
    this.previous.set(frame);

    // Candidates from one camera frame are released together, so confidence
    // reflects every onset in that frame once each has been judged.
    const group = { members: [], certain: !temporalOnly && !!reference };
    for (const p of fresh) {
      const verdict = this.#screen(p, frame, { brightnessFloor });
      if (verdict) {
        this.reject(verdict, p);
        continue;
      }
      const candidate = {
        ...p,
        time,
        gain: this.gain,
        offset: this.offset,
        profile,
        chromaFloor,
        judged: true,
      };
      const reason = this.#judge(candidate, window.refs, profile);
      if (reason) {
        // A later source frame can only add projected content: rejection
        // against the frames available now is final.
        this.reject(reason, candidate);
        continue;
      }
      // The frame the camera was showing may not have arrived yet. Wait for
      // it only when it could change the verdict: a candidate far more
      // saturated than anything in the whole projected scene is released
      // immediately (normal laser shots), so feedback is not delayed. The
      // capture time is unchanged either way.
      if (
        profile &&
        defer &&
        history &&
        !window.bracketed &&
        !this.#beyondScene(candidate, window.refs, profile)
      ) {
        candidate.judged = false;
        candidate.until = time + profile.defer;
      }
      group.members.push(candidate);
    }
    let out = released;
    if (group.members.some((c) => !c.judged)) this.pending.push(group);
    else if (group.members.length) out = [...released, ...this.#finish(group)];
    if (out.length) this.lastShot = time;
    return out;
  }
  // Ambiguous simultaneous blobs stay review-only; never arbitrarily choose a
  // shooter. A fragmented spot also stays review-only (conservative), but
  // rejected motion blobs elsewhere do not demote a lone genuine dot.
  #finish(group) {
    const high =
      group.certain &&
      group.members.length === 1 &&
      group.members[0].islands === 1;
    return group.members.map((c) =>
      this.#publish({ ...c, confidence: high ? "high" : "review" }),
    );
  }
  // Camera-only evidence, available immediately. Returns a rejection reason.
  #screen(p, frame, { brightnessFloor }) {
    if (brightnessFloor && p.peakBrightness < brightnessFloor)
      return "below calibrated brightness";
    p.samples = p.members.map((q) => ({
      p: q,
      c: chroma(frame, q * 4, this.color),
    }));
    return null;
  }
  // Source-dependent evidence: applied only where the projected content
  // itself changes across the frames the camera could be showing.
  #judge(c, refs, profile) {
    if (!profile || refs.length < 2) return null;
    const { width: w, height: h } = this;
    const selected = this.color === "red" ? 0 : 1;
    const reach = Math.max(8, Math.round(w * profile.reach));
    // Stationary regions never reach the checks below: they behave exactly
    // as without the guard.
    if (
      !sourceMoving(refs, c.box, w, h, selected, this.threshold, c.gain, reach)
    )
      return null;
    const ceiling = localCeiling(refs, c.box, w, h, selected, reach);
    const floor =
      c.gain * ceiling + c.offset + this.threshold * profile.peakFactor;
    if (c.peakChroma < floor) return "scene color";
    // Where projected content moves, a strike must also be a meaningful
    // fraction of this laser's verified strength: faint color fringes on
    // fast-moving content (e.g. a spinning star on a DLP projector) can clear
    // a low noise threshold. Stationary regions never apply this.
    if (c.chromaFloor && c.peakChroma < c.chromaFloor)
      return "below calibrated laser strength";
    // Only pixels clearly more saturated than the local projected content
    // belong to the emission. Report their center, so moving content that
    // merged with the dot cannot drag the published impact point.
    const laser = c.samples.filter((s) => s.c >= floor);
    if (laser.length < c.samples.length) {
      let sx = 0,
        sy = 0;
      for (const { p } of laser) {
        sx += p % w;
        sy += Math.floor(p / w);
      }
      c.x = sx / laser.length / (w - 1);
      c.y = sy / laser.length / (h - 1);
      c.pixels = laser.length;
    }
    return null;
  }
  #beyondScene(c, refs, profile) {
    if (!refs.length) return false;
    const selected = this.color === "red" ? 0 : 1;
    const ceiling = Math.max(...refs.map((r) => sceneCeiling(r, selected)));
    return (
      c.peakChroma >=
      c.gain * ceiling + c.offset + this.threshold * profile.peakFactor
    );
  }
  #publish(c) {
    if (c.track) c.track.jump = true;
    if (Number.isFinite(c.peakChroma))
      this.strength.shotMin = Math.min(
        this.strength.shotMin ?? Infinity,
        c.peakChroma,
      );
    return {
      x: c.x,
      y: c.y,
      pixels: c.pixels,
      peakBrightness: c.peakBrightness,
      peakChroma: c.peakChroma,
      confidence: c.confidence,
      time: c.time,
    };
  }
  // Release candidates whose next source frame has arrived (or that waited
  // the profile's maximum), judging them against the full bracket.
  #resolve(history, time) {
    if (!this.pending.length) return [];
    const out = [];
    this.pending = this.pending.filter((group) => {
      group.members = group.members.filter((c) => {
        if (c.judged) return true;
        const window = referenceSpan(history, c.time, c.profile.span);
        if (!window.bracketed && time < c.until) return true;
        c.judged = true;
        const reason = this.#judge(c, window.refs, c.profile);
        if (reason) this.reject(reason, c);
        return !reason;
      });
      if (group.members.some((c) => !c.judged)) return true;
      out.push(...this.#finish(group));
      return false;
    });
    return out;
  }
  reject(reason, candidate = null) {
    this.reasons[reason] = (this.reasons[reason] || 0) + 1;
    if (
      ["scene color", "below calibrated laser strength"].includes(reason) &&
      Number.isFinite(candidate?.peakChroma)
    )
      this.strength.rejectedMax = Math.max(
        this.strength.rejectedMax ?? -Infinity,
        candidate.peakChroma,
      );
    // Stop following rejected projected motion: its track would otherwise
    // swallow a genuine dot landing on the moving object as a "continuation".
    if (candidate?.track) candidate.track.rejected = true;
  }
}
export function chooseReference(camera, history, time, maxAge = 400) {
  let best = null,
    bestError = Infinity;
  for (const ref of history) {
    if (Math.abs(time - ref.time) > maxAge) continue;
    let error = 0,
      n = 0;
    // Grayscale comparison limits influence of the laser chroma itself.
    for (let i = 0; i < camera.length; i += 128) {
      error += Math.abs(
        camera[i] +
          camera[i + 1] +
          camera[i + 2] -
          (ref.data[i] + ref.data[i + 1] + ref.data[i + 2]),
      );
      n++;
    }
    if (
      n &&
      (error / n < bestError ||
        (error / n === bestError && (!best || ref.time > best.time)))
    ) {
      bestError = error / n;
      best = ref;
    }
  }
  return best;
}
