import test from "node:test";
import assert from "node:assert/strict";
import { rangePresets, presetScenario } from "../public/core/range-presets.js";
import {
  validateScenario,
  targetRotation,
  turnDirection,
} from "../public/core/scenario.js";
import { isReactive, isSteel } from "../public/core/reactive-types.js";

const deg = (r) => Math.round((r * 180) / Math.PI);

test("Every built-in range is a valid scenario and loads as an independent copy", () => {
  assert.deepEqual(
    rangePresets.map((p) => p.id),
    ["traditional", "steel-challenge", "shoot-dont-shoot", "three-gun"],
  );
  for (const { id } of rangePresets) {
    const s = presetScenario(id);
    assert.deepEqual(validateScenario(s), s, id);
    presetScenario(id).targets.length = 0;
    assert.ok(presetScenario(id).targets.length > 0, id);
  }
  assert.throws(() => presetScenario("missing"));
});

test("Traditional lanes: four scoring targets in a row in front of the shooter", () => {
  const s = presetScenario("traditional");
  assert.equal(s.targets.length, 4);
  assert.equal(new Set(s.targets.map((t) => t.z)).size, 1);
  const xs = s.targets.map((t) => t.x);
  assert.deepEqual(
    xs,
    [...xs].sort((a, b) => a - b),
  );
  assert.ok(s.targets.every((t) => t.kind === "shoot" && t.zones.length));
  assert.equal(s.cameraMotion, false);
});

test("Steel challenge: Texas star, dueling tree and scattered plates", () => {
  const s = presetScenario("steel-challenge");
  const assets = s.targets.map((t) => t.asset);
  assert.ok(assets.includes("texas-star"));
  assert.ok(assets.includes("dueling-tree"));
  assert.ok(assets.filter((a) => a === "drop-plate").length >= 5);
  assert.ok(s.targets.every(isSteel));
  // Scattered in depth and height, not a single line.
  assert.ok(new Set(s.targets.map((t) => t.z)).size >= 5);
  assert.ok(new Set(s.targets.map((t) => t.elevation)).size >= 3);
});

test("Shoot / don't shoot: edge-on cardboard turns randomly to its shoot front or no-shoot back", () => {
  const s = presetScenario("shoot-dont-shoot");
  for (const t of s.targets) {
    assert.equal(t.asset, "cardboard");
    assert.equal(t.kind, "shoot");
    assert.equal(t.backRole, "no-shoot");
    // At rest the edge points at the shooter (x = 0, z = 8).
    const facing = Math.round((Math.atan2(-t.x, 8 - t.z) * 180) / Math.PI);
    assert.equal(deg(targetRotation(t, 0, 1)), facing + 90);
    const leg = t.turn.hold + t.turn.duration;
    const faces = new Set();
    for (const seed of [1, 2, 3])
      for (let cycle = 0; cycle < 8; cycle++) {
        const exposed = cycle * 2 * leg + leg + t.turn.hold / 2;
        const edge = cycle * 2 * leg + t.turn.hold / 2;
        // 0: SHOOT front toward the shooter; 180: NO SHOOT back.
        const face = deg(targetRotation(t, exposed, seed)) - facing;
        assert.ok([0, 180].includes(face), `${t.id} ${face}`);
        assert.equal(deg(targetRotation(t, edge, seed)), facing + 90);
        faces.add(face);
      }
    assert.deepEqual([...faces].sort(), [0, 180], t.id);
  }
});

test("Random turn sequences repeat for the same run seed and differ between runs", () => {
  const sequence = (seed, id = "turner") =>
    Array.from({ length: 32 }, (_, cycle) => turnDirection(seed, id, cycle));
  const run = 1733000000000;
  assert.deepEqual(sequence(run), sequence(run));
  assert.notDeepEqual(sequence(run), sequence(run + 1));
  assert.notDeepEqual(sequence(run, "a"), sequence(run, "b"));
  const right = sequence(run).filter((d) => d > 0).length;
  assert.ok(right > 8 && right < 24, `${right}/32`);
  // Without random the existing alternating turn is unchanged by the seed.
  const t = {
    id: "x",
    asset: "cardboard",
    start: 0,
    rotation: 0,
    turn: { enabled: true, angle: 180, hold: 1, duration: 0.5 },
  };
  assert.equal(targetRotation(t, 2, 1), targetRotation(t, 2, 99));
  t.turn.random = "yes";
  assert.throws(() =>
    validateScenario({
      ...presetScenario("shoot-dont-shoot"),
      targets: [{ ...presetScenario("shoot-dont-shoot").targets[0], ...t }],
    }),
  );
});

test("3-gun course: steel, barricades and a camera that moves between positions", () => {
  const s = presetScenario("three-gun");
  assert.equal(s.cameraMotion, true);
  assert.equal(s.pauseAtSegments, true);
  assert.ok(s.cameraPath.length >= 4);
  assert.equal(s.cameraSegments.length, s.cameraPath.length - 1);
  assert.ok(s.targets.filter(isSteel).length >= 8);
  assert.ok(s.targets.some((t) => t.kind === "no-shoot"));
  const barricades = s.barriers.map((b) => b.asset);
  for (const asset of ["block", "window", "wall"])
    assert.ok(barricades.includes(asset), asset);
  assert.ok(s.targets.filter(isReactive).every((t) => t.path.length === 0));
});
