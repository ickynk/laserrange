// Track foreground against a background which is frozen ONLY beneath the
// tracked footprint. Other pixels learn every frame, so unrelated video color
// cannot hold a screen-wide latch. Continuation accepts streaks, unlike onset.
export function advancePulse(
  frame,
  previous,
  track,
  width,
  height,
  color,
  threshold,
  { reference = null, gain = 1, offset = 0 } = {},
) {
  const selected = color === "green" ? 1 : 0;
  const chroma = (a, i) =>
    a[i + selected] - Math.max(a[i + (selected ? 0 : 1)], a[i + 2]);
  const mask = new Uint8Array(width * height);
  let total = 0;
  for (let y = 2; y < height - 2; y++)
    for (let x = 2; x < width - 2; x++) {
      const i = (y * width + x) * 4,
        c = chroma(frame, i);
      if (
        frame[i + selected] < 40 ||
        c < threshold * 0.5 ||
        c - chroma(track.before, i) < threshold * 0.4
      )
        continue;
      if (reference) {
        let expected = -255;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++)
            expected = Math.max(
              expected,
              chroma(reference, ((y + dy) * width + x + dx) * 4),
            );
        if (c - (gain * expected + offset) < threshold * 0.4) continue;
      }
      mask[y * width + x] = 1;
      total++;
    }
  // A cut/large color wash is background evidence, not one laser emission.
  if (total > Math.max(50, width * height * 0.02)) return null;
  const blobs = [];
  for (let p = 0; p < mask.length; p++)
    if (mask[p]) {
      const queue = [p],
        pixels = [];
      mask[p] = 0;
      let sx = 0,
        sy = 0,
        minX = width,
        maxX = 0,
        minY = height,
        maxY = 0,
        rising = 0,
        peak = -Infinity;
      while (queue.length) {
        const q = queue.pop(),
          x = q % width,
          y = Math.floor(q / width);
        pixels.push(q);
        sx += x;
        sy += y;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        if (chroma(frame, q * 4) - chroma(previous, q * 4) >= threshold * 0.4)
          rising++;
        peak = Math.max(peak, chroma(frame, q * 4));
        for (const n of [q - 1, q + 1, q - width, q + width])
          if (
            n >= 0 &&
            n < mask.length &&
            mask[n] &&
            Math.abs((n % width) - x) <= 1
          ) {
            mask[n] = 0;
            queue.push(n);
          }
      }
      // A guarded track (track.floor set) follows only laser-like content: a
      // track would otherwise latch onto a moving projected object after the
      // emission ends and swallow a later shot as its "continuation".
      if (pixels.length >= 2 && !(peak < track.floor))
        blobs.push({
          pixels,
          rising,
          minX,
          maxX,
          minY,
          maxY,
          x: sx / pixels.length,
          y: sy / pixels.length,
        });
    }
  const distance = (b) => Math.hypot(b.x - track.x, b.y - track.y);
  blobs.sort((a, b) => distance(a) - distance(b));
  const compact = blobs.filter(
    (b) =>
      Math.max(b.maxX - b.minX + 1, b.maxY - b.minY + 1) /
        Math.max(1, Math.min(b.maxX - b.minX + 1, b.maxY - b.minY + 1)) <
      4,
  );
  const heads = compact.length ? compact : blobs;
  const nearby = heads.find((b) => distance(b) <= Math.max(4, width * 0.03));
  // With no sampled off-frame, a displaced foreground is ambiguous with a
  // moving emission. Follow its first appearance, never move the published hit.
  // Only tracks of accepted laser shots may follow a displaced emission; a
  // track of unverified or rejected projected motion (jump === false) follows
  // nearby content only, so it can never capture a distant laser onset.
  const next =
    nearby || (track.jump === false ? null : heads.find((b) => b.rising >= 2));
  if (!next) return null;
  const owned = [next];
  // Disconnected thin streaks can accompany the compact moving head.
  for (const b of blobs)
    if (
      b !== next &&
      Math.max(b.maxX - b.minX + 1, b.maxY - b.minY + 1) /
        Math.max(1, Math.min(b.maxX - b.minX + 1, b.maxY - b.minY + 1)) >=
        4
    )
      owned.push(b);
  const keep = new Map();
  for (const b of owned)
    for (const p of b.pixels) keep.set(p, track.before.slice(p * 4, p * 4 + 4));
  track.before.set(frame);
  for (const [p, rgba] of keep) track.before.set(rgba, p * 4);
  track.x = next.x;
  track.y = next.y;
  return owned;
}
