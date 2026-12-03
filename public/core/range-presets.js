// Built-in ranges shipped with the package. Each is a plain scenario (the same
// format as saved and imported ranges), so it can be loaded, edited, saved
// and shared like any other range.
//
// World layout: the shooter stands at x = 0, z = 8 looking down -z; the
// backstop is at z = -22. Units are metres and seconds.

const steel = (id, asset, x, z, extra = {}) => ({
  id,
  asset,
  x,
  z,
  width: 0.45,
  height: 0.7,
  kind: "shoot",
  start: 0,
  end: extra.end ?? 600,
  path: [],
  speed: 1,
  elevation: 0,
  impactStrength: 1,
  hitsToFall: 1,
  ...extra,
});

// A block under each raised steel plate so it does not float.
const stands = (targets) =>
  targets
    .filter((t) => t.asset === "drop-plate" && t.elevation > 0)
    .map((t) => ({
      id: `${t.id}-stand`,
      asset: "block",
      x: t.x,
      z: t.z,
      width: 0.8,
      height: t.elevation,
      depth: 0.8,
    }));

// Scoring rings matching the drawn bullseye (centre at 50% / 45.6% of the
// face; ring radii 50, 100, 150 and 210 px on the 512 x 768 texture).
const rings = [
  [10, 50],
  [8, 100],
  [6, 150],
  [4, 210],
].map(([points, r]) => ({
  name: String(points),
  shape: "ellipse",
  x: 0.5,
  y: 350 / 768,
  width: (2 * r) / 512,
  height: (2 * r) / 768,
  points,
}));

function traditional() {
  const duration = 120;
  return {
    version: 1,
    name: "Traditional lanes · 4 targets",
    duration,
    cameraPath: [{ x: 0, z: 8 }],
    cameraMotion: false,
    cameraHeight: 1.65,
    cameraFov: 55,
    targets: [-4.2, -1.4, 1.4, 4.2].map((x, i) => ({
      id: `lane-${i + 1}`,
      asset: "bullseye",
      x,
      z: -2,
      width: 1.2,
      height: 1.8,
      kind: "shoot",
      start: 0,
      end: duration,
      path: [],
      speed: 1,
      zones: rings,
    })),
    barriers: [],
    session: { countdown: 3, beep: true },
  };
}

function steelChallenge() {
  const duration = 90;
  const end = duration;
  const targets = [
    steel("texas-star", "texas-star", 0, -7, {
      width: 2.2,
      height: 2.6,
      end,
    }),
    steel("dueling-tree", "dueling-tree", -4.5, -4, {
      width: 1.1,
      height: 2,
      end,
    }),
    steel("plate-1", "drop-plate", -6.5, 0, { end }),
    steel("plate-2", "drop-plate", -2.4, -1.5, { elevation: 0.4, end }),
    steel("plate-3", "drop-plate", 2.4, -1, { end }),
    steel("plate-4", "drop-plate", 5.2, -3, { elevation: 0.6, end }),
    steel("plate-5", "drop-plate", -2.2, -10, { elevation: 0.9, end }),
    steel("plate-6", "drop-plate", 3.4, -10.5, { elevation: 0.3, end }),
    steel("plate-7", "drop-plate", 7, -8, { elevation: 1.2, end }),
    steel("popper-left", "slide-plate", -7.5, -7, {
      width: 0.35,
      height: 1.7,
      end,
    }),
    steel("popper-right", "slide-plate", 8, -4.5, {
      width: 0.35,
      height: 1.7,
      end,
    }),
  ];
  return {
    version: 1,
    name: "Steel challenge · star, tree and plates",
    duration,
    cameraPath: [{ x: 0, z: 8 }],
    cameraMotion: false,
    cameraHeight: 1.65,
    cameraFov: 55,
    targets,
    barriers: stands(targets),
    session: { countdown: 3, beep: true },
  };
}

function shootDontShoot() {
  const duration = 60;
  // Edge-on at rest (rotation 90); each cycle turns 90 degrees either way:
  // to the SHOOT front or to the NO SHOOT back. Different holds keep the
  // targets out of step with each other.
  const z = -3;
  const turner = (id, x, hold) => ({
    id,
    asset: "cardboard",
    x,
    z,
    width: 0.9,
    height: 1.8,
    kind: "shoot",
    start: 0,
    end: duration,
    path: [],
    speed: 1,
    // Edge pointed at the shooter's eye even off-centre (shooter at z = 8).
    rotation: Math.round(90 + (Math.atan2(-x, 8 - z) * 180) / Math.PI),
    backImageMode: "repeat",
    backRole: "no-shoot",
    turn: { enabled: true, random: true, angle: 90, hold, duration: 0.3 },
  });
  return {
    version: 1,
    name: "Shoot / don't shoot · turning cardboard",
    duration,
    cameraPath: [{ x: 0, z: 8 }],
    cameraMotion: false,
    cameraHeight: 1.65,
    cameraFov: 55,
    targets: [
      turner("turner-left", -3, 2),
      turner("turner-centre", 0, 2.6),
      turner("turner-right", 3, 3.2),
    ],
    barriers: [],
    session: { countdown: 3, beep: true },
  };
}

function threeGun() {
  const duration = 240;
  const end = duration;
  const plate = (id, x, z, elevation) =>
    steel(id, "drop-plate", x, z, { elevation, end });
  const paper = (id, x, z, kind) => ({
    id,
    asset: "cardboard",
    x,
    z,
    width: 0.9,
    height: 1.8,
    kind,
    start: 0,
    end,
    path: [],
    speed: 1,
  });
  const targets = [
    // Position 1: plates over a low barricade.
    plate("p1-plate-1", -7.5, -3, 0.4),
    plate("p1-plate-2", -5.2, -5, 0.9),
    plate("p1-plate-3", -3, -3.5, 0),
    plate("p1-plate-4", -7, -7.5, 0.6),
    // Position 2: through the window.
    steel("p2-texas-star", "texas-star", 1, -14, {
      width: 2.2,
      height: 2.6,
      end,
    }),
    steel("p2-popper-left", "slide-plate", -1.8, -11.5, {
      width: 0.35,
      height: 1.7,
      end,
    }),
    steel("p2-popper-right", "slide-plate", 1.6, -10.5, {
      width: 0.35,
      height: 1.7,
      end,
    }),
    // Position 3: dueling tree, paper and a no-shoot past the wall.
    steel("p3-dueling-tree", "dueling-tree", 6, -16, {
      width: 1.1,
      height: 2,
      end,
    }),
    paper("p3-paper-1", 8.8, -14, "shoot"),
    paper("p3-paper-2", 3.4, -15, "shoot"),
    paper("p3-no-shoot", 7.6, -12.5, "no-shoot"),
    plate("p3-plate-1", 9.8, -17.5, 0.5),
    plate("p3-plate-2", 2.2, -17.5, 0.5),
  ];
  return {
    version: 1,
    name: "3-gun course · three positions",
    duration,
    // Start box, then three shooting positions. The viewpoint walks to each
    // position and holds there; press Next segment (or say "Moving") to move on.
    cameraPath: [
      { x: 0, z: 7 },
      { x: -4, z: 2.5 },
      { x: 0, z: -2.8 },
      { x: 4, z: -8 },
    ],
    cameraMotion: true,
    pauseAtSegments: true,
    cameraSpeed: 1.2,
    cameraHeight: 1.65,
    cameraFov: 60,
    cameraFocusBlend: 1,
    cameraSegments: [
      { focus: { x: -5.5, y: 0.9, z: -5 } },
      { focus: { x: 1, y: 1.3, z: -13 } },
      { focus: { x: 6, y: 1.1, z: -16 } },
    ],
    targets,
    barriers: [
      ...stands(targets),
      // Bay walls.
      {
        id: "bay-left",
        asset: "wall",
        x: -11,
        z: -6,
        width: 20,
        height: 2.5,
        depth: 0.3,
        rotation: 90,
      },
      {
        id: "bay-right",
        asset: "wall",
        x: 12,
        z: -6,
        width: 20,
        height: 2.5,
        depth: 0.3,
        rotation: 90,
      },
      // Position 1: low barricade and drum.
      {
        id: "p1-barricade",
        asset: "block",
        x: -4.6,
        z: -0.3,
        width: 1.6,
        height: 0.75,
        depth: 0.4,
      },
      {
        id: "p1-drum",
        asset: "drum",
        x: -2.8,
        z: 0.6,
        width: 0.6,
        height: 0.9,
        depth: 0.6,
      },
      // Position 2: window to shoot through.
      {
        id: "p2-window",
        asset: "window",
        x: 0,
        z: -4,
        width: 1.8,
        height: 2.2,
        depth: 0.15,
      },
      // Position 3: wall on the left; engage to the right of it.
      {
        id: "p3-wall",
        asset: "wall",
        x: 2.6,
        z: -9.4,
        width: 1.2,
        height: 2.2,
        depth: 0.2,
      },
      {
        id: "p3-ports",
        asset: "ports",
        x: 6.8,
        z: -9.6,
        width: 1.4,
        height: 2,
        depth: 0.35,
        rotation: 90,
      },
    ],
    session: { countdown: 3, beep: true },
  };
}

export const rangePresets = [
  { id: "traditional", build: traditional },
  { id: "steel-challenge", build: steelChallenge },
  { id: "shoot-dont-shoot", build: shootDontShoot },
  { id: "three-gun", build: threeGun },
];

export function presetScenario(id) {
  const preset = rangePresets.find((p) => p.id === id);
  if (!preset) throw Error("Unknown built-in range.");
  return preset.build();
}
