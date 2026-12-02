// Moving-scene guard for laser onsets.
//
// A laser emission ADDS light more saturated than anything the projector
// shows. Moving projected content (targets, viewpoint travel, debris, video)
// also produces colored onsets, because the camera sees the scene between the
// ~11 Hz source frames the phone receives and fast content appears where no
// single source frame had it. Wherever the projected content around a
// candidate changes across the frames the camera could be showing, a strike
// must therefore be clearly more saturated than that nearby content. Regions
// whose projection is still are untouched, so stationary drills behave
// exactly as without the guard. There is no time-based cooldown.
//
// All coordinates are processing-frame pixels; RGBA arrays are 0–255.

const chromaAt = (data, i, selected) =>
  data[i + selected] - Math.max(data[i + (selected ? 0 : 1)], data[i + 2]);

export const motionProfiles = {
  // Previous behavior: no moving-scene checks.
  off: null,
  balanced: {
    reach: 0.06, // fraction of width projected content may move per frame
    peakFactor: 1, // required excess over local projected chroma, x threshold
    span: 300, // ms of display + capture latency considered
    defer: 300, // maximum ms to wait for a frame rendered after capture
  },
  strict: {
    reach: 0.1,
    peakFactor: 1.5,
    span: 400,
    defer: 400,
  },
};

export function motionProfile(name) {
  return Object.prototype.hasOwnProperty.call(motionProfiles, name)
    ? motionProfiles[name]
    : motionProfiles.balanced;
}

// Every source frame the camera could plausibly be showing at capture time
// `time` (host clock): those rendered within the profile's display/capture
// latency span before it. The single best-matching frame is NOT trusted here:
// small moving objects barely change a whole-frame match score, so it can be
// hundreds of milliseconds off. `bracketed` reports whether a frame rendered
// at or after the capture has arrived, so the displayed scene lies inside
// the span. A small allowance covers phone/host clock-offset error.
export function referenceSpan(history, time, span) {
  const refs = (history || [])
    .filter((r) => r.time >= time - span && r.time <= time + 50)
    .sort((a, b) => a.time - b.time);
  // Any frame drawn at or after capture brackets the displayed scene, even if
  // it falls outside the span (frames arrive ~90 ms apart).
  const bracketed = (history || []).some((r) => r.time >= time - 20);
  return { refs, bracketed };
}

// Most saturated laser-channel chroma anywhere in a source frame, shared by
// at least four pixels: single JPEG noise pixels are ignored, but even a
// small distant target is counted. Cached on the (immutable) frame object.
export function sceneCeiling(ref, selected) {
  const key = selected ? "ceilingGreen" : "ceilingRed";
  if (ref[key] !== undefined) return ref[key];
  const bins = new Uint32Array(511);
  for (let i = 0; i < ref.data.length; i += 4)
    bins[chromaAt(ref.data, i, selected) + 255]++;
  let seen = 0,
    ceiling = -255;
  for (let b = 510; b >= 0; b--)
    if ((seen += bins[b]) >= 4) {
      ceiling = b - 255;
      break;
    }
  ref[key] = ceiling;
  return ceiling;
}

function clampBox(box, pad, width, height) {
  return {
    x0: Math.max(0, box.minX - pad),
    x1: Math.min(width - 1, box.maxX + pad),
    y0: Math.max(0, box.minY - pad),
    y1: Math.min(height - 1, box.maxY + pad),
  };
}

// True when the projected laser-channel chroma changes around the candidate
// across the candidate source frames: something colored is moving there.
export function sourceMoving(
  refs,
  box,
  width,
  height,
  selected,
  threshold,
  gain,
  radius,
) {
  if (refs.length < 2) return false;
  const b = clampBox(box, radius, width, height);
  const limit = threshold * 0.5;
  for (let y = b.y0; y <= b.y1; y++)
    for (let x = b.x0; x <= b.x1; x++) {
      const i = (y * width + x) * 4;
      let lo = Infinity,
        hi = -Infinity;
      for (const r of refs) {
        const c = chromaAt(r.data, i, selected);
        if (c < lo) lo = c;
        if (c > hi) hi = c;
      }
      if ((hi - lo) * Math.max(1, gain) >= limit) return true;
    }
  return false;
}

// True when the projected laser-channel chroma changes anywhere across the
// candidate source frames (sampled sparsely): the scene is moving.
export function sceneMoving(refs, selected, threshold, gain) {
  if (refs.length < 2) return false;
  const limit = threshold * 0.5;
  let changed = 0;
  for (let i = 0; i < refs[0].data.length; i += 4 * 7) {
    let lo = Infinity,
      hi = -Infinity;
    for (const r of refs) {
      const c = chromaAt(r.data, i, selected);
      if (c < lo) lo = c;
      if (c > hi) hi = c;
    }
    if ((hi - lo) * Math.max(1, gain) >= limit && ++changed >= 3) return true;
  }
  return false;
}

// Most saturated laser-channel chroma any candidate source frame shows near
// the candidate, within `reach` pixels: how far projected content can travel
// between two source frames. While that region moves, position and timing
// cannot separate displaced content from a new dot, so a strike must be
// clearly more saturated than this local ceiling.
export function localCeiling(refs, box, width, height, selected, reach) {
  const b = clampBox(box, reach, width, height);
  let ceiling = -255;
  for (const r of refs)
    for (let y = b.y0; y <= b.y1; y++)
      for (let x = b.x0; x <= b.x1; x++) {
        const c = chromaAt(r.data, (y * width + x) * 4, selected);
        if (c > ceiling) ceiling = c;
      }
  return ceiling;
}
