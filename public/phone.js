import {
  meterChart,
  exposureAdjustment,
  verifiedVideoFloor,
  laserStrengthFloor,
  measureResponse,
  responseThreshold,
} from "./core/response-calibration.js";
import { installCameraControls } from "./core/camera-controls.js";
import {
  cameraAdvisory,
  sanitizeCameraHealth,
  cameraCapabilities,
  applyCameraSettings,
} from "./core/camera-health.js";
import { VoiceControl } from "./core/voice-control.js";
import { VideoPulseFilter } from "./core/video-filter.js";
import {
  detectCalibration,
  manualCalibration,
  outerCorners,
} from "./core/corners.js";
import { manualAnchors } from "./core/calibration-board.js";
import { alignmentView } from "./core/alignment-view.js";
import { Channel } from "./core/channel.js";
import { warpMap, warp, project } from "./core/geometry.js";
import { LaserDetector, chooseReference } from "./core/detector.js";
const videoFilter = new VideoPulseFilter(480, 270);
const $ = (id) => document.getElementById(id),
  notify = (m) => ($("phoneNotice").textContent = m);
const W = 480,
  H = 270,
  detector = new LaserDetector(W, H),
  capture = document.createElement("canvas"),
  captureCtx = capture.getContext("2d", { willReadFrequently: true }),
  rectCtx = $("rectified").getContext("2d", { willReadFrequently: true }),
  out = rectCtx.createImageData(W, H),
  referenceCanvas = document.createElement("canvas");
referenceCanvas.width = W;
referenceCanvas.height = H;
const referenceCtx = referenceCanvas.getContext("2d", {
  willReadFrequently: true,
});
let channel,
  stream,
  corners = [],
  manualPoints = [],
  calibrationTransform = null,
  mapping = null,
  referenceHistory = [],
  baselineFrames = [],
  baselineUntil = 0,
  baselineDone = false,
  testing = false,
  testCount = 0,
  armed = false,
  mode = "3d",
  frameCount = 0,
  lastTelemetry = 0,
  lastVideoTime = -1,
  loopGeneration = 0,
  wakeLock = null,
  lastReferenceAge = 0,
  connected = false,
  adaptingUntil = 0,
  adaptationFrames = [],
  validatedThreshold = 55,
  manualThreshold = null,
  detectedShots = 0,
  autoUntil = 0,
  autoLast = 0,
  autoCandidate = null,
  autoFailure = "No codes detected yet.",
  autoStable = 0,
  patternActive = false,
  autoRequested = false,
  pendingPattern = null,
  patternTimer;
let alignmentQuality = null;
let videoBrightnessFloor = 0;
// Minimum laser chroma from verified pulses (see laserStrengthFloor).
let laserChromaFloor = 0,
  testChromas = [];
let lastCameraFrame = 0,
  cameraStalled = false;
let voiceRunId = null,
  pendingVoice = null,
  voiceReplyTimer;
const voice = new VoiceControl({
  Recognition: window.SpeechRecognition || window.webkitSpeechRecognition,
  available: () => connected && !document.hidden,
  runId: () => voiceRunId,
  fast: () => $("fastVoice").checked,
  command: (command, runId) => {
    if (!runId) {
      $("voiceResult").textContent = "Start a session first.";
      return;
    }
    clearTimeout(voiceReplyTimer);
    pendingVoice = crypto.randomUUID();
    const id = pendingVoice;
    voiceReplyTimer = setTimeout(() => {
      if (pendingVoice === id) {
        pendingVoice = null;
        $("voiceResult").textContent =
          "Command not confirmed. Check the range before repeating.";
      }
    }, 3500);
    channel.send({
      type: "voice-command",
      command,
      runId,
      id: pendingVoice,
      time: channel.now(),
    });
    $("voiceResult").textContent = `Heard ${command} · waiting for range…`;
  },
  status: (message, enabled) => {
    $("voiceStatus").textContent = voice.Recognition
      ? message
      : "Speech recognition unavailable in this browser. Existing range controls still work.";
    $("enableVoice").disabled = enabled || !voice.Recognition;
    $("disableVoice").disabled = !enabled;
  },
});
$("enableVoice").onclick = () => voice.start();
$("disableVoice").onclick = () => voice.stop();
$("fastVoice").onchange = () => voice.resetRun();
if (!voice.Recognition) {
  $("enableVoice").disabled = true;
  $("voiceStatus").textContent =
    "Speech recognition unavailable in this browser. Existing range controls still work.";
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden)
    voice.stop(
      "Voice stopped while phone is in the background. Enable again when ready.",
    );
});
window.addEventListener("pagehide", () => voice.stop());
const pairParams = new URLSearchParams(location.hash.slice(1));
let phonePairKey = pairParams.get("key") || undefined;
$("code").value = pairParams.get("code") || "";
$("code").oninput = () => {
  phonePairKey = undefined;
};
if (phonePairKey) notify("Secure phone link loaded. Connecting…");
history.replaceState(null, "", location.pathname);
function ready(value) {
  armed = value;
  channel?.send({ type: "ready", ready: value });
  $("arm").textContent = value ? "Detection armed" : "Arm detection";
}
function invalidate(reason, { keepCorners = false } = {}) {
  cancelResponse();
  videoFilter.reset();
  autoUntil = 0;
  resumeDetection = false;
  ready(false);
  adaptingUntil = 0;
  channel?.send({ type: "sensitivity", active: false });
  adaptationFrames = [];
  baselineDone = false;
  videoBrightnessFloor = 0;
  laserChromaFloor = 0;
  testing = false;
  testCount = 0;
  testChromas = [];
  baselineFrames = [];
  baselineUntil = 0;
  detector.reset();
  $("arm").disabled = true;
  $("testStatus").textContent = "0 / 3 pulses detected";
  if (!keepCorners) {
    alignmentQuality = null;
    channel?.send({ type: "alignment-changed" });
    corners = [];
    manualPoints = [];
    calibrationTransform = null;
    mapping = null;
    drawCorners();
  }
  if (reason) notify(reason);
}
// Background changes do not change the fixed camera-to-screen mapping.
function refreshSensitivity() {
  videoFilter.reset();
  referenceHistory = [];
  if (!mapping || !baselineDone || testing || responseRun) return;
  adaptingUntil = performance.now() + 900;
  channel?.send({ type: "sensitivity", active: true });
  adaptationFrames = [];
  notify(
    "Screen alignment retained. Adjusting sensitivity automatically; hold fire briefly.",
  );
}
$("connect").onclick = () => {
  voice.stop();
  voiceRunId = null;
  pendingVoice = null;
  if (channel) channel.close();
  connected = false;
  invalidate();
  channel = new Channel({
    role: "phone",
    code: $("code").value.trim(),
    phoneToken: phonePairKey,
  });
  channel
    .on("joined", (m) => {
      connected = m.hostOnline !== false;
      if (!connected)
        return pauseDetection(
          "Host reconnecting. Alignment retained; hold fire.",
        );
      if (m.reconnected && mapping && baselineDone) restoreConnection();
      else if (setup) continueSetup();
      else notify("Connected. Tap Start setup.");
    })
    .on("reconnecting", () => {
      voice.stop("Connection lost. Enable voice again after reconnecting.");
      voiceRunId = null;
      pendingVoice = null;
      connected = false;
      pauseDetection(
        "Network interrupted. Reconnecting automatically; alignment retained.",
      );
    })
    .on("host-online", () => {
      connected = true;
      if (setup?.stage === "connect") continueSetup();
      else if (!mapping || !baselineDone)
        notify(
          "Host connection restored. Complete camera setup before arming detection.",
        );
      else restoreConnection();
    })
    .on("voice-state", (m) => {
      if (voiceRunId !== m.runId) {
        voiceRunId = m.runId;
        pendingVoice = null;
        voice.resetRun();
      }
    })
    .on("voice-result", (m) => {
      if (m.id === pendingVoice) {
        clearTimeout(voiceReplyTimer);
        $("voiceResult").textContent = m.message;
        pendingVoice = null;
      }
    })
    .on("zero-status", (m) => {
      $("zeroStatus").textContent = m.message;
      $("applyZero").disabled = !m.canApply;
      $("cancelZero").disabled = !m.active;
    })
    .on("camera-control", (m) => {
      if (Math.abs((channel?.now() ?? Date.now()) - m.time) > 3000) return;
      const result = cameraAction(m.action);
      channel.send({ type: "camera-control-result", id: m.id, ...result });
    })
    .on("reference", receiveReference)
    .on("response-shown", (m) => {
      if (
        responseRun?.phase === "wait" &&
        responseRun.id === m.id &&
        responseRun.step === m.step
      ) {
        responseRun.phase = "settle";
        responseRun.until = performance.now() + 2200;
      }
    })
    .on("mode", (m) => {
      if (mode !== m.mode) {
        mode = m.mode;
        refreshSensitivity();
      }
    })
    .on("pattern", (m) => {
      // A state report sent before the host saw our request (e.g. on joining)
      // must not cancel the pending request; the host's answer follows.
      if (pendingPattern !== null && (m.active === true) !== pendingPattern) {
        patternActive = m.active === true;
        return;
      }
      pendingPattern = null;
      clearTimeout(patternTimer);
      if (responseRun && responseRun.phase !== "wait")
        cancelResponse(
          "Calibration display changed. Alignment retained; restart guided calibration.",
        );
      patternActive = m.active === true;
      if (!patternActive) {
        cancelResponse(
          "Guided calibration interrupted. Retry when the projector is ready.",
        );
        autoUntil = 0;
        autoRequested = false;
        $("alignmentStatus").textContent =
          "Projector returned to range. Screen alignment retained.";
      }
      refreshSensitivity();
      if (patternActive && autoRequested) {
        if (stream) beginAuto();
        else
          $("alignmentStatus").textContent =
            "Pattern shown. Enable the camera to align automatically.";
      }
    })
    .on("reset", (m) => {
      if (m.preserveAlignment) refreshSensitivity();
      else invalidate("Display source changed. Align the new projected frame.");
    })
    .on("closed", (m) => {
      voice.stop("Connection closed. Reconnect before enabling voice.");
      connected = false;
      failSetup(typeof m === "string" ? m : "Connection closed.");
      invalidate(m);
    })
    .on("host-offline", () => {
      voice.stop("Host disconnected. Enable voice again after reconnecting.");
      voiceRunId = null;
      connected = false;
      pauseDetection("Host reconnecting. Alignment retained; hold fire.");
    })
    .on("fault", notify);
};
// Video and moving-scene rejections share Range Health's reason counters.
// Laser strength numbers for tuning: calibrated floor, weakest accepted shot
// and strongest rejected moving-scene candidate (laser-channel chroma).
function strengthSummary() {
  const { rejectedMax, shotMin } = detector.strength;
  const parts = [
    laserChromaFloor ? `floor ${laserChromaFloor}` : null,
    shotMin !== null ? `weakest shot ${shotMin}` : null,
    rejectedMax !== null ? `strongest rejected motion ${rejectedMax}` : null,
  ].filter(Boolean);
  return parts.length ? ` Laser strength: ${parts.join(" · ")}.` : "";
}
function combinedReasons() {
  const out = { ...videoFilter.reasons };
  for (const [reason, count] of Object.entries(detector.reasons))
    out[reason] = (out[reason] || 0) + count;
  return out;
}
const motionProfileKey = "laser-range.motion-filter";
try {
  const saved = localStorage.getItem(motionProfileKey);
  if (["balanced", "strict", "off"].includes(saved))
    $("motionFilterProfile").value = saved;
} catch {}
$("motionFilterProfile").addEventListener("change", () => {
  try {
    localStorage.setItem(motionProfileKey, $("motionFilterProfile").value);
  } catch {}
});
async function receiveReference(m) {
  try {
    const bitmap = new Image();
    bitmap.src = m.image;
    await bitmap.decode();
    referenceCtx.drawImage(bitmap, 0, 0, W, H);
    referenceHistory.push({
      time: m.time,
      data: referenceCtx.getImageData(0, 0, W, H).data,
    });
    referenceHistory.sort((a, b) => a.time - b.time);
    if (referenceHistory.length > 20)
      referenceHistory.splice(0, referenceHistory.length - 20);
  } catch {
    notify(
      "Reference frame could not be decoded. Detection will require manual review.",
    );
  }
}
async function startCamera() {
  if (cameraControls.busy)
    return notify("Wait for the camera setting change to finish.");
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)
    return notify(
      "Phone cameras require trusted HTTPS. Use docs/SETUP.md to configure the host certificate or HTTPS tunnel.",
    );
  invalidate();
  stream?.getTracks().forEach((t) => t.stop());
  loopGeneration++;
  lastVideoTime = -1;
  lastCameraFrame = performance.now();
  cameraStalled = false;
  try {
    const deviceId = $("cameraSelect").value;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        ...(deviceId
          ? { deviceId: { exact: deviceId } }
          : { facingMode: { ideal: "environment" } }),
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60, min: 24 },
      },
    });
    $("camera").srcObject = stream;
    await $("camera").play();
    capture.width = $("camera").videoWidth;
    capture.height = $("camera").videoHeight;
    $("cornerOverlay").width = capture.width;
    $("cornerOverlay").height = capture.height;
    const devices = await navigator.mediaDevices.enumerateDevices(),
      selected = stream.getVideoTracks()[0].getSettings().deviceId;
    $("cameraSelect").replaceChildren();
    for (const d of devices.filter((d) => d.kind === "videoinput"))
      $("cameraSelect").add(new Option(d.label || "Camera", d.deviceId));
    $("cameraSelect").value = selected;
    stream.getVideoTracks()[0].onended = () =>
      invalidate("Camera stopped. Enable it and recalibrate.");
    cameraControls.refresh();
    try {
      wakeLock = await navigator.wakeLock?.request("screen");
    } catch {}
    notify(
      "Camera running. Show the host calibration screen, then locate its four corners.",
    );
    drawCorners();
    if (patternActive && autoRequested) beginAuto();
    const generation = loopGeneration;
    const next = () => {
      if (generation !== loopGeneration) return;
      processFrame();
      if ($("camera").requestVideoFrameCallback)
        $("camera").requestVideoFrameCallback(next);
      else requestAnimationFrame(next);
    };
    next();
  } catch (e) {
    notify(`Camera unavailable: ${e.message}`);
  }
}
$("startCamera").onclick = startCamera;
$("cameraSelect").onchange = startCamera;
const cameraControls = installCameraControls({
  root: $("cameraHardwareControls"),
  track: () => stream?.getVideoTracks()[0],
  blocked: () =>
    voiceRunId !== null ||
    !!(
      patternActive ||
      testing ||
      baselineUntil ||
      autoUntil ||
      adaptingUntil
    ) ||
    document.hidden,
  before: () => {
    videoBrightnessFloor = 0; // A measured optical margin no longer applies after hardware changes.
    laserChromaFloor = 0;
    pauseDetection("Applying camera settings — hold fire.");
  },
  after: (success) => {
    if (success) refreshSensitivity();
    else {
      resumeDetection = false;
      ready(false);
    }
  },
});
function cameraAction(action) {
  const fail = (message) => ({ accepted: false, message });
  if (!["pause", "resume", "refresh"].includes(action))
    return fail("Unknown camera action.");
  if (
    voiceRunId !== null ||
    patternActive ||
    testing ||
    baselineUntil ||
    autoUntil ||
    cameraControls.busy ||
    adaptingUntil
  )
    return fail(
      "End the session and wait for calibration/settings to finish first.",
    );
  if (action === "pause") {
    resumeDetection = false;
    ready(false);
    videoFilter.reset();
    return { accepted: true, message: "Detection paused. Alignment retained." };
  }
  if (
    !connected ||
    document.hidden ||
    stream?.getVideoTracks()[0]?.readyState !== "live" ||
    stream.getVideoTracks()[0].muted ||
    performance.now() - lastCameraFrame > 2500
  )
    return fail(
      "Bring the connected phone camera to the foreground and resume its preview first.",
    );
  if (!mapping || !baselineDone || testCount < 3)
    return fail(
      "Complete alignment, baseline and three test pulses on the phone first.",
    );
  if (action === "resume") {
    resumeDetection = true;
    ready(false);
  } else pauseDetection("Refreshing sensitivity — hold fire.");
  refreshSensitivity();
  return {
    accepted: true,
    message:
      "Sensitivity refresh started. Corners and pulse check retained; hold fire until ready.",
  };
}
for (const [id, action] of [
  ["refreshCameraSensitivity", "refresh"],
  ["resumeCameraDetection", "resume"],
  ["pauseCameraDetection", "pause"],
])
  $(id).onclick = () => notify(cameraAction(action).message);
$("resumeCameraPreview").onclick = async () => {
  try {
    if (voiceRunId !== null || cameraControls.busy)
      return notify("End the session before recovering the preview.");
    if (stream?.getVideoTracks()[0]?.readyState !== "live")
      return notify("Camera stopped. Enable it and recheck alignment.");
    await $("camera").play();
    notify(
      "Preview resume requested. Wait for fresh frames before resuming detection.",
    );
  } catch (e) {
    notify(`Preview could not resume: ${e.message}`);
  }
};
function drawCorners() {
  const c = $("cornerOverlay"),
    x = c.getContext("2d");
  x.clearRect(0, 0, c.width, c.height);
  x.lineWidth = Math.max(2, c.width / 400);
  x.strokeStyle = "#00ffff";
  x.fillStyle = "#00ffff";
  x.font = `bold ${Math.max(18, c.width / 35)}px sans-serif`;
  const anchors = calibrationTransform
    ? manualAnchors.map(([u, v]) => project(calibrationTransform, u, v))
    : manualPoints;
  anchors.forEach(([u, v], i) => {
    x.beginPath();
    x.arc(u * c.width, v * c.height, 10, 0, Math.PI * 2);
    x.stroke();
    x.fillText(String(i + 1), u * c.width + 14, v * c.height + 10);
  });
  if (corners.length > 1) {
    x.beginPath();
    corners.forEach(([u, v], i) =>
      i
        ? x.lineTo(u * c.width, v * c.height)
        : x.moveTo(u * c.width, v * c.height),
    );
    if (corners.length === 4) x.closePath();
    x.stroke();
  }
  $("cornerStatus").textContent =
    `${mapping ? 4 : manualPoints.length} / 4 anchors${mapping ? " · aligned" : ""}`;
}
function applyCalibration(transform) {
  alignmentQuality = { method: "manual", rms: null, checkError: null };
  channel?.send({ type: "alignment-changed" });
  corners = outerCorners(transform);
  calibrationTransform = transform;
  mapping = warpMap(transform, W, H, capture.width, capture.height);
  detector.reset();
  drawCorners();
  notify(
    "Screen aligned. Check the numbered overlay circles match the printed crosshair centers, then capture a baseline.",
  );
}
function placeCorner(point) {
  if (!stream) return notify("Enable the camera first.");
  autoUntil = 0;
  autoRequested = false;
  if (mapping || manualPoints.length === 4) invalidate(null);
  manualPoints.push(point);
  if (manualPoints.length === 4) {
    try {
      applyCalibration(manualCalibration(manualPoints).transform);
      manualAlign = false;
    } catch (error) {
      mapping = null;
      calibrationTransform = null;
      corners = [];
      drawCorners();
      $("alignmentStatus").textContent =
        `${error.message} Undo the last point or reset and retry.`;
      return;
    }
  }
  drawCorners();
  $("alignmentStatus").textContent = mapping
    ? "Manually aligned using crosshair centers. Verify all four overlay circles coincide with crosshairs before baseline."
    : `Tap the exact CENTER of crosshair ${manualPoints.length + 1}. Do not tap the frame edges or code corners.`;
}
// Taps on the preview only place corners in explicit manual alignment, so a
// stray touch (or scroll) can never discard a working alignment.
let manualAlign = false;
const alignment = alignmentView($("alignmentViewport"), $("alignmentImage"), {
  onPoint: (point) => {
    if (manualAlign) return placeCorner(point);
    $("alignmentStatus").textContent =
      "Preview locked: taps do not change alignment. To place corners by hand, use Reset anchors under Manual setup.";
  },
  onZoom: (scale) => ($("zoomLevel").textContent = `${scale.toFixed(1)}×`),
});
$("zoomIn").onclick = () => alignment.zoom(1.4);
$("zoomOut").onclick = () => alignment.zoom(1 / 1.4);
$("fitImage").onclick = () => alignment.fit();
$("panImage").onchange = () => alignment.setPan($("panImage").checked);
$("resetCorners").onclick = () => {
  autoRequested = false;
  manualAlign = true;
  invalidate("Tap the centers of numbered crosshairs 1 → 2 → 3 → 4.");
  $("alignmentStatus").textContent =
    "Manual alignment: tap crosshair CENTERS 1 → 2 → 3 → 4. Do not tap the outer frame or code corners. Zoom and pan as needed.";
};
$("undoCorner").onclick = () => {
  const remaining = manualPoints.slice(0, -1);
  manualAlign = true;
  autoRequested = false;
  invalidate();
  manualPoints = remaining;
  drawCorners();
  $("alignmentStatus").textContent =
    "Last anchor removed. Tap its corrected crosshair center.";
};
function beginAuto() {
  if (!stream) return notify("Enable the camera first.");
  invalidate();
  autoRequested = false;
  autoUntil = performance.now() + 8000;
  autoLast = 0;
  autoStable = 0;
  autoCandidate = null;
  autoFailure = "No codes detected yet.";
  $("alignmentStatus").textContent =
    "Finding 5 black-and-white codes and checking alignment. Keep the camera steady…";
}
function requestPattern(active) {
  if (!connected) return notify("Connect to the host first.");
  autoRequested = active;
  autoUntil = 0;
  pendingPattern = active;
  channel.send({ type: "calibration-request", active });
  $("alignmentStatus").textContent = active
    ? "Requesting calibration screen…"
    : "Returning projector to range…";
  clearTimeout(patternTimer);
  patternTimer = setTimeout(() => {
    pendingPattern = null;
    autoRequested = false;
    $("alignmentStatus").textContent =
      "No response from the host. Check the operator connection and try again.";
    if (active) failSetup("no response from the operator page.");
  }, 5000);
}
$("showPattern").onclick = () => requestPattern(true);
$("hidePattern").onclick = () => requestPattern(false);
$("autoCorners").onclick = () =>
  patternActive ? beginAuto() : requestPattern(true);
function tryAuto(time) {
  if (!autoUntil || time - autoLast < 180) return;
  autoLast = time;
  if (time > autoUntil) {
    autoUntil = 0;
    $("alignmentStatus").textContent =
      `Automatic alignment could not find a stable pattern. ${autoFailure} Retry, or use Reset anchors and tap crosshair centers 1–4.`;
    failSetup(
      "automatic alignment could not find the pattern. Check that all five codes are in view, then retry, or align manually under Manual setup and tap Retry setup.",
    );
    return;
  }
  captureCtx.drawImage($("camera"), 0, 0, capture.width, capture.height);
  try {
    const result = detectCalibration(
      captureCtx.getImageData(0, 0, capture.width, capture.height).data,
      capture.width,
      capture.height,
    );
    const found = result.corners;
    const stable =
      autoCandidate &&
      found.every(
        (p, i) =>
          Math.hypot(p[0] - autoCandidate[i][0], p[1] - autoCandidate[i][1]) <
          0.006,
      );
    autoStable = stable ? autoStable + 1 : 1;
    autoCandidate = found;
    if (autoStable >= 3) {
      applyCalibration(result.transform);
      alignmentQuality = {
        method: "auto",
        rms: result.rms,
        checkError: result.checkError,
      };
      autoUntil = 0;
      manualAlign = false;
      if (setup?.stage === "align") {
        setup.aligned = true;
        // Let exposure settle on the pattern before metering.
        setTimeout(continueSetup, 2500);
      }
      $("alignmentStatus").textContent =
        `Automatically aligned: 5/5 codes; fit ${result.rms.toFixed(1)} px, independent center check ${result.checkError.toFixed(1)} px (camera pixels). Verify numbered overlay circles match the crosshairs, then capture baseline.`;
    }
  } catch (error) {
    autoFailure = error.message;
    $("alignmentStatus").textContent =
      `Finding calibration codes: ${autoFailure}`;
    autoStable = 0;
    autoCandidate = null;
  }
}
for (const action of ["start", "apply", "cancel", "clear"])
  $(action + "Zero").onclick = () => {
    if (!connected) return notify("Connect to the host first.");
    if (action === "start" && !armed)
      return notify("Arm detection before starting a screen zero.");
    channel.send({ type: "zero-request", action });
  };
$("laserColor").onchange = () => {
  channel?.send({ type: "alignment-changed" });
  detector.color = $("laserColor").value;
  invalidate("Laser color changed. Capture a new baseline and test pulses.", {
    keepCorners: true,
  });
};
$("threshold").oninput = () => {
  cancelResponse(
    "Manual sensitivity selected. Run the pulse check before arming.",
  );
  videoBrightnessFloor = 0;
  laserChromaFloor = 0;
  manualThreshold = Number($("threshold").value);
  validatedThreshold = manualThreshold;
  detector.threshold = manualThreshold;
  resumeDetection = false;
  $("thresholdValue").textContent = detector.threshold;
  ready(false);
  testCount = 0;
  testChromas = [];
  testing = false;
  $("arm").disabled = true;
  $("testStatus").textContent = "0 / 3 pulses detected";
};
$("baseline").onclick = () => {
  if (!mapping) return notify("Align the screen first.");
  invalidate(null, { keepCorners: true });
  baselineUntil = performance.now() + 3000;
  baselineFrames = [];
  notify("Capturing baseline for 3 seconds. Do not fire.");
};
$("test").onclick = () => {
  if (responseRun) return;
  if (!baselineDone) return notify("Capture a baseline first.");
  ready(false);
  testCount = 0;
  testChromas = [];
  testing = true;
  // An in-flight scene refresh must not consume the first verification flashes.
  adaptingUntil = 0;
  adaptationFrames = [];
  channel?.send({ type: "sensitivity", active: false });
  detector.reset();
  // Seed onset detection with the latest aligned frame so an immediate first
  // test pulse is not consumed as the detector's initial background.
  detector.previous = new Uint8ClampedArray(out.data);
  $("arm").disabled = true;
  $("testStatus").textContent = "0 / 3 pulses detected";
  notify(
    "Fire three separate test pulses onto the calibration screen. Check their positions in the rectified preview.",
  );
};
$("arm").onclick = () => {
  if (!connected || !mapping || !baselineDone || testCount < 3)
    return notify(
      "Connect, align, capture baseline, and detect three test pulses first.",
    );
  testing = false;
  validatedThreshold = detector.threshold;
  ready(true);
  notify(
    "Detection armed. Return the host to its range, then start a live session.",
  );
};
$("disarm").onclick = () => {
  cancelResponse("Guided calibration cancelled.");
  resumeDetection = false;
  ready(false);
  notify("Detection disarmed.");
};

// Audible cues let the shooter run calibration from the firing line without
// looking at (or touching) the phone. Unlocked by the Start setup tap.
let soundContext = null;
function unlockSound() {
  try {
    soundContext ||= new AudioContext();
    soundContext.resume?.();
  } catch {}
}
const cues = {
  go: [
    [880, 0.09],
    [1320, 0.12],
  ], // fire three pulses now
  pulse: [[1250, 0.06]], // one pulse counted
  pass: [
    [990, 0.08],
    [1320, 0.12],
  ], // background passed
  retry: [[330, 0.3]], // background restarts; hold fire
  done: [
    [660, 0.1],
    [880, 0.1],
    [1320, 0.22],
  ], // armed
  fail: [
    [300, 0.25],
    [220, 0.35],
  ],
};
function sound(cue) {
  navigator.vibrate?.(cue === "retry" || cue === "fail" ? [200, 100, 200] : 40);
  const c = soundContext;
  if (!c || c.state !== "running") return;
  let t = c.currentTime + 0.01;
  for (const [frequency, duration] of cues[cue]) {
    const osc = c.createOscillator(),
      gain = c.createGain();
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(gain).connect(c.destination);
    osc.start(t);
    osc.stop(t + duration + 0.02);
    t += duration + 0.05;
  }
}

// One-tap setup: connect, start the camera, auto-align, run guided
// calibration (which advances itself), arm and return the projector to the
// range. Each tap of Start setup resumes from the first incomplete step.
let setup = null;
const setupStages = ["connect", "camera", "align", "calibrate", "armed"];
function showSetup(stage, failed = false) {
  const current = setupStages.indexOf(stage);
  for (const [i, name] of setupStages.entries()) {
    const item = document.querySelector(`#setupSteps [data-stage="${name}"]`);
    item.className =
      i < current || (name === "armed" && stage === "armed")
        ? "done"
        : i === current
          ? failed
            ? "failed"
            : "active"
          : "";
  }
  $("setupStart").textContent =
    stage === "armed"
      ? "Run setup again"
      : failed
        ? "Retry setup"
        : "Start setup";
  $("setupStart").disabled = !!setup;
  $("setupCancel").hidden = !setup;
}
function continueSetup() {
  if (!setup) return;
  if (!connected) {
    setup.stage = "connect";
    showSetup("connect");
    $("connect").click();
    return; // resumes from the joined / host-online handlers
  }
  if (!stream) {
    setup.stage = "camera";
    showSetup("camera");
    startCamera().then(() =>
      stream
        ? continueSetup()
        : failSetup("Camera unavailable. Allow camera access, then retry."),
    );
    return;
  }
  if (!setup.aligned && !(mapping && alignmentQuality?.method === "manual")) {
    setup.stage = "align";
    showSetup("align");
    if (patternActive) beginAuto();
    else requestPattern(true);
    return; // resumes when automatic alignment succeeds
  }
  setup.stage = "calibrate";
  showSetup("calibrate");
  if (!startResponse()) failSetup("Guided calibration could not start.");
}
function failSetup(message) {
  if (!setup) return;
  const stage = setup.stage;
  setup = null;
  sound("fail");
  showSetup(stage, true);
  notify(`Setup stopped: ${message}`);
}
function finishSetup() {
  if (!setup) return;
  setup = null;
  showSetup("armed");
  requestPattern(false);
}
$("setupCancel").onclick = () => {
  if (!setup) return;
  if (responseRun) cancelResponse("Setup cancelled. Alignment retained.");
  else failSetup("cancelled.");
};
$("setupStart").onclick = () => {
  unlockSound();
  setup = { stage: "connect", aligned: false };
  notify("Setup running. Leave the phone in place; listen for the beeps.");
  continueSetup();
};

function beginPulses(r, time) {
  r.phase = "pulses";
  r.until = time + 120000;
  r.lastHit = time;
  sound("go");
  responseMessage(
    `${r.step}: fire exactly 3 separate pulses near the crosshair. Detected 0/3. Continues 2 seconds after the third. Threshold ${detector.threshold}.`,
  );
}

// Guided response calibration never changes geometric alignment or shooter zero.
let responseRun = null;
const responseOrder = ["chart-high", "dark", "gray", "bright"];
function responseMessage(message) {
  $("responseStatus").textContent = message;
}
function cancelResponse(message) {
  if (!responseRun) return;
  responseRun = null;
  channel?.send({
    type: "response-request",
    step: "cancel",
    id: crypto.randomUUID(),
  });
  $("responseCancel").hidden = true;
  clearInterval(responseWatch);
  if (message) {
    responseMessage(message);
    failSetup(message);
  }
}
let responseWatch;
function responseStep(index) {
  Object.assign(responseRun, {
    index,
    step: responseOrder[index],
    id: crypto.randomUUID(),
    phase: "wait",
    until: performance.now() + 8000,
    frames: [],
    hits: 0,
    peaks: [],
    chromas: [],
    retries: 0,
    remeasures: 0,
  });
  responseMessage(
    `Step ${index + 1}/${responseOrder.length}: ${responseRun.step}. Hold fire while the display and exposure settle.`,
  );
  channel.send({
    type: "response-request",
    step: responseRun.step,
    id: responseRun.id,
  });
}
function startResponse() {
  if (
    !connected ||
    !mapping ||
    !stream ||
    document.hidden ||
    voiceRunId ||
    cameraControls.busy
  ) {
    notify(
      "Connect and align the running camera; end the session before guided calibration.",
    );
    return false;
  }
  invalidate(null, { keepCorners: true });
  manualThreshold = null;
  responseRun = {
    measurements: [],
    total: 0,
    exposureAttempts: 0,
    allPeaks: [],
    allChromas: [],
    exposureNote: "",
  };
  $("responseReport").textContent = "";
  $("responseCancel").hidden = false;
  responseStep(0);
  responseWatch = setInterval(() => {
    if (!responseRun) return;
    if (
      performance.now() - lastCameraFrame > 2500 ||
      performance.now() > responseRun.until + 3000
    )
      cancelResponse(
        "Calibration timed out or camera stopped. Alignment retained; retry with a live projector and camera.",
      );
  }, 500);
  return true;
}
$("responseStart").onclick = () => {
  unlockSound();
  startResponse();
};
$("responseCancel").onclick = () =>
  cancelResponse("Cancelled. Alignment retained; detection remains disarmed.");
// Measure the same background again after extra settling time (up to twice).
function remeasureResponse(r, time, reason) {
  if (r.remeasures >= 2) return false;
  r.remeasures++;
  r.phase = "settle";
  r.until = time + 1500;
  r.frames = [];
  responseMessage(
    `${reason} Letting the camera settle and measuring again (${r.remeasures}/2); hold fire.`,
  );
  return true;
}
// Wrong pulse counts retry the same background automatically: too many
// detections raise the threshold, too few lower it (never below measured
// noise). No phone interaction is needed.
const RESPONSE_QUIET = 2000, // hold after the third pulse before advancing
  RESPONSE_PARTIAL = 8000, // idle time after a partial count before retrying
  RESPONSE_RETRIES = 4;
function retryResponse(r, increase, reason) {
  if (++r.retries > RESPONSE_RETRIES) {
    cancelResponse(
      `${reason} The ${r.step} background still failed after ${RESPONSE_RETRIES} automatic retries. Check laser aim, exposure and lighting, then run setup again.`,
    );
    return;
  }
  const old = r.threshold;
  const floor = responseThreshold(r.measurements);
  r.threshold = increase
    ? Math.min(180, old + Math.max(3, Math.ceil(old * 0.15)))
    : Math.max(floor, old - Math.max(2, Math.ceil(old * 0.1)));
  detector.reset();
  detector.threshold = r.threshold;
  r.hits = 0;
  r.peaks = [];
  r.chromas = [];
  r.phase = "retry-settle";
  r.until = performance.now() + 2500;
  sound("retry");
  responseMessage(
    `${reason} ${r.step} retained. Threshold ${old} → ${r.threshold}. Hold fire; this background restarts automatically.`,
  );
}
function tuneResponseExposure(r, meter, time) {
  const track = stream?.getVideoTracks()[0];
  const { supported, settings } = cameraCapabilities(track);
  const decision = exposureAdjustment(supported, settings, meter);
  if (
    r.exposureBefore?.direction &&
    (meter.white - r.exposureBefore.white) * r.exposureBefore.direction < 3 &&
    !(
      r.exposureBefore.white >= 250 &&
      meter.white >= 250 &&
      r.exposureAttempts < 3
    )
  ) {
    throw Error(
      "Camera setting read back, but the chart did not respond. Automatic exposure stopped; adjust camera/projector lighting and retry with automatic exposure unchecked.",
    );
  }
  r.exposureBefore = null;
  if (!$("responseExposure").checked) {
    r.exposureNote = "Exposure left unchanged by request.";
    return false;
  }
  if (decision.status === "contrast")
    throw Error(
      "Chart contrast is too low. Check alignment, ambient light and projector contrast.",
    );
  if (
    !["adjust", "lock"].includes(decision.status) ||
    r.exposureAttempts >= 6
  ) {
    r.exposureNote =
      decision.status === "ready"
        ? `Measured chart white ${meter.white.toFixed(0)}/255; exposure in range. ${settings.exposureMode === "manual" ? "Manual exposure confirmed." : "Exposure lock unavailable; the camera may still adapt to scenes."}`
        : "Automatic exposure unavailable or at its limit; using measured noise and pulse verification. Camera exposure may still change with the scene.";
    return false;
  }
  r.phase = "exposure";
  r.until = time + 10000;
  r.exposureAttempts++;
  r.exposureBefore = { white: meter.white, direction: decision.direction };
  responseMessage(
    `Measuring exposure: chart white ${meter.white.toFixed(0)}/255. Adjusting camera (${r.exposureAttempts}/6); hold fire.`,
  );
  applyCameraSettings(track, decision.patch)
    .then(() => {
      cameraControls.refresh();
      if (responseRun !== r) return;
      if (stream?.getVideoTracks()[0] !== track) throw Error("Camera changed");
      // Keep the same projector chart. Wait for actual new camera frames before metering again.
      r.phase = "settle";
      r.until = performance.now() + 1800;
    })
    .catch((e) => {
      if (responseRun === r)
        cancelResponse(
          `Exposure could not be verified: ${e.message}. Alignment retained; disable automatic exposure to use measured-noise calibration, or adjust camera settings and retry.`,
        );
    });
  return true;
}

function processResponse(frame, time) {
  const r = responseRun;
  if (r.phase === "wait" || r.phase === "exposure") return;
  if (r.phase === "retry-settle") {
    if (time < r.until) return;
    detector.previous = new Uint8ClampedArray(frame);
    beginPulses(r, time);
    return;
  }
  if (r.phase === "settle") {
    if (time < r.until) return;
    r.phase = "measure";
    r.sampleAt = time - 35;
    r.until = time + 1400;
    r.frames = [];
  }
  if (r.phase === "measure") {
    if (r.frames.length < 40 && time - r.sampleAt >= 35) {
      r.frames.push(new Uint8ClampedArray(frame));
      r.sampleAt = time;
    }
    if (time < r.until) return;
    try {
      let measurement;
      try {
        measurement = measureResponse(r.frames, $("laserColor").value);
      } catch (e) {
        // Brightness still changing: give the camera more time first.
        if (remeasureResponse(r, time, e.message)) return;
        throw e;
      }
      if (r.index === 0) {
        const meter = meterChart(r.frames, W, H, $("laserColor").value);
        if (tuneResponseExposure(r, meter, time)) return;
        r.ceiling = meter.ceiling;
      }
      const needed = responseThreshold([measurement]);
      if (r.index > 0 && needed > r.threshold) {
        // Cameras without an exposure lock keep adapting to each background.
        // Re-measure first; if the noise is real, raise the threshold rather
        // than stop. Pulses are then verified at the raised threshold.
        const reason = `${r.step} background noise ${measurement.noise.toFixed(1)} needs threshold ${needed}, above ${r.threshold}.`;
        if (remeasureResponse(r, time, reason)) return;
        if (needed >= 180)
          throw Error(
            `${reason} That is too noisy to separate a laser. Reduce ambient light or camera exposure.`,
          );
        r.thresholdNote = ` Threshold raised ${r.threshold} → ${needed} for ${r.step} background noise.`;
        r.threshold = needed;
        if (r.index > 1) {
          // Earlier backgrounds passed at the lower threshold: verify them again.
          r.measurements = r.measurements.slice(0, 1);
          r.total = 0;
          r.allPeaks = [];
          r.allChromas = [];
          responseMessage(
            `${reason} Threshold raised to ${needed}; repeating the dark background so every check uses it. Hold fire.`,
          );
          responseStep(1);
          return;
        }
      }
      r.measurements.push(measurement);
      $("responseReport").textContent =
        r.exposureNote +
        (r.thresholdNote || "") +
        " " +
        r.measurements
          .map(
            (m, i) =>
              `${responseOrder[i]}: noise ${m.noise.toFixed(1)}, brightness ${m.brightness.toFixed(0)}/255, clipped ${(100 * m.clipped).toFixed(1)}%`,
          )
          .join(" · ");
      r.frames = [];
      if (r.index === 0) {
        r.threshold = responseThreshold(r.measurements);
        responseStep(r.index + 1);
        return;
      }
      if (measurement.clipped > 0.15)
        throw Error(
          "Too much clipped light on this background. Lower camera exposure or projector brightness and retry.",
        );
      detector.color = $("laserColor").value;
      detector.threshold = r.threshold;
      detector.reset();
      detector.previous = new Uint8ClampedArray(frame);
      beginPulses(r, time);
    } catch (e) {
      cancelResponse(
        e.message + " Alignment retained; retry guided calibration.",
      );
    }
    return;
  }
  const hits = detector.detect(frame, null, time, { temporalOnly: true });
  if (r.phase === "pulses") {
    if (hits.length) {
      r.hits += hits.length;
      r.lastHit = time;
      r.peaks.push(...hits.map((hit) => hit.peakBrightness));
      r.chromas.push(...hits.map((hit) => hit.peakChroma));
      sound("pulse");
    }
    if (r.hits > 3) {
      retryResponse(r, true, `Expected 3 pulses, detected ${r.hits}.`);
      return;
    }
    if (r.hits === 3) {
      // Advance on its own once nothing else registers for two seconds.
      r.phase = "quiet";
      r.until = time + RESPONSE_QUIET;
      responseMessage(
        `${r.step}: detected 3/3 pulses. Hold fire; continuing in 2 seconds.`,
      );
      return;
    }
    if (hits.length)
      responseMessage(
        `${r.step}: detected ${r.hits}/3 pulses. Threshold ${detector.threshold}.`,
      );
    else if (r.hits && time - r.lastHit > RESPONSE_PARTIAL)
      retryResponse(r, false, `Expected 3 pulses, detected ${r.hits}.`);
  } else if (r.phase === "quiet") {
    if (hits.length) {
      retryResponse(
        r,
        true,
        "Unexpected detection within 2 seconds of the third pulse.",
      );
      return;
    }
    if (time >= r.until) {
      r.total += r.hits;
      r.allPeaks.push(...r.peaks);
      r.allChromas.push(...r.chromas);
      if (r.index < responseOrder.length - 1) {
        sound("pass");
        responseStep(r.index + 1);
        return;
      }
      const threshold = detector.threshold;
      videoBrightnessFloor = verifiedVideoFloor(
        r.ceiling,
        r.allPeaks,
        Math.max(...r.measurements.map((m) => m.noise)),
      );
      laserChromaFloor = laserStrengthFloor(r.allChromas);
      $("responseReport").textContent += laserChromaFloor
        ? ` · Laser strength floor ${laserChromaFloor} (weakest verified pulse ${Math.min(...r.allChromas)}).`
        : "";
      $("responseReport").textContent += videoBrightnessFloor
        ? ` · Verified video brightness floor ${videoBrightnessFloor}/255.`
        : " · No verified laser/background brightness gap: video uses onset guards; colored flashes still need review.";
      cancelResponse();
      detector.reset();
      detector.threshold = threshold;
      baselineDone = true;
      testCount = 3;
      validatedThreshold = threshold;
      $("threshold").value = threshold;
      $("thresholdValue").textContent = threshold;
      $("testStatus").textContent =
        "9 / 9 guided pulses verified · three no-fire checks passed";
      $("arm").disabled = !connected;
      responseMessage(
        `Calibration complete. Threshold ${threshold}; dark, gray and bright checks passed. Detection armed; run a counted moving/video test before relying on it. Video rejection counts remain visible below.`,
      );
      sound("done");
      // Armed and back to the range with no further phone interaction.
      ready(true);
      notify(
        "Setup complete: detection armed and the projector returned to the range. You can put the phone down.",
      );
      finishSetup();
    }
  }
}

function processFrame() {
  const video = $("camera");
  if (
    video.readyState < 2 ||
    document.hidden ||
    video.currentTime === lastVideoTime
  )
    return;
  lastVideoTime = video.currentTime;
  lastCameraFrame = performance.now();
  if (cameraStalled && !stream?.getVideoTracks()[0]?.muted) {
    cameraStalled = false;
    if (resumeDetection) restoreConnection();
  }
  if (
    capture.width !== video.videoWidth ||
    capture.height !== video.videoHeight
  ) {
    invalidate(
      "Camera resolution changed. Enable camera again and recalibrate.",
    );
    return;
  }
  tryAuto(performance.now());
  frameCount++;
  const clock = channel?.now() ?? Date.now();
  if (mapping) {
    captureCtx.drawImage(video, 0, 0, capture.width, capture.height);
    warp(
      captureCtx.getImageData(0, 0, capture.width, capture.height).data,
      mapping,
      out.data,
    );
    rectCtx.putImageData(out, 0, 0);
    if (responseRun) {
      processResponse(out.data, performance.now());
    } else if (baselineUntil) {
      if (performance.now() < baselineUntil) {
        if (baselineFrames.length < 90)
          baselineFrames.push(new Uint8ClampedArray(out.data));
      } else {
        baselineUntil = 0;
        try {
          const threshold = detector.calibrate(
            baselineFrames,
            $("laserColor").value,
          );
          baselineDone = true;
          detector.threshold = manualThreshold ?? threshold;
          validatedThreshold = detector.threshold;
          $("threshold").value = detector.threshold;
          $("thresholdValue").textContent = detector.threshold;
          const ref = chooseReference(out.data, referenceHistory, clock);
          if (ref) detector.photometric(out.data, ref.data);
          notify("Baseline captured. Run the three-pulse laser check.");
        } catch (e) {
          notify(e.message);
        }
        baselineFrames = [];
      }
    } else if (adaptingUntil) {
      adaptationFrames.push(new Uint8ClampedArray(out.data));
      if (adaptationFrames.length > 30) adaptationFrames.shift();
      if (performance.now() >= adaptingUntil && adaptationFrames.length >= 10) {
        detector.adapt(adaptationFrames, validatedThreshold);
        const ref = chooseReference(out.data, referenceHistory, clock);
        if (ref) detector.photometric(out.data, ref.data);
        $("threshold").value = detector.threshold;
        $("thresholdValue").textContent = detector.threshold;
        adaptingUntil = 0;
        if (resumeDetection && connected && !document.hidden) {
          resumeDetection = false;
          ready(true);
        }
        channel?.send({ type: "sensitivity", active: false });
        adaptationFrames = [];
        notify(
          armed
            ? "Detection armed. Screen alignment retained; sensitivity updated."
            : "Sensitivity updated. Screen alignment retained.",
        );
      }
    } else if (testing || armed) {
      const ref =
        mode === "youtube" && !patternActive
          ? null
          : chooseReference(out.data, referenceHistory, clock);
      lastReferenceAge = ref ? clock - ref.time : 9999;
      const videoMode = mode !== "3d" && !patternActive && !testing;
      if (ref) detector.photometric(out.data, ref.data);
      // The moving-scene guard applies to the 3D range and uploaded video
      // (both supply source frames) and to the static pulse check, so
      // qualification exercises the live path. YouTube has no source frames.
      // Only the 3D range waits for the next source frame: the video onset
      // filter must examine the same camera frame as the detector.
      const guarded = mode !== "youtube" || patternActive || testing;
      const liveRange = mode === "3d" && !patternActive && !testing;
      let hits = detector.detect(out.data, ref?.data, clock, {
        temporalOnly: !ref,
        history: referenceHistory,
        motion: guarded ? $("motionFilterProfile").value : "off",
        defer: liveRange,
        brightnessFloor: liveRange ? videoBrightnessFloor : 0,
        chromaFloor: patternActive || testing ? 0 : laserChromaFloor,
      });
      if (videoMode) {
        // Uploaded media has a readable source: do not turn missing frames into shots.
        if (mode === "upload" && !ref) {
          videoFilter.reset();
          hits = [];
        } else {
          hits = videoFilter.process(out.data, hits, clock, {
            color: detector.color,
            threshold: detector.threshold,
            brightnessFloor: videoBrightnessFloor,
            profile: $("videoFilterProfile").value,
            image: () => $("rectified").toDataURL("image/jpeg", 0.75),
          });
        }
        $("videoFilterStatus").textContent =
          mode === "upload" && !ref
            ? "Video detection waiting for fresh source frames."
            : `${ref ? "Source subtraction +" : "YouTube: camera-only"} pulse filter · ${videoFilter.candidates} candidates · ${videoFilter.confirmed} accepted · ${
                Object.entries(videoFilter.reasons)
                  .map(([reason, count]) => `${count} ${reason}`)
                  .join(", ") || "no rejections"
              }`;
      } else videoFilter.reset();
      for (const hit of hits) {
        const image = hit.image || $("rectified").toDataURL("image/jpeg", 0.75);
        rectCtx.strokeStyle = "white";
        rectCtx.lineWidth = 2;
        rectCtx.strokeRect(hit.x * W - 7, hit.y * H - 7, 14, 14);
        if (testing) {
          testCount++;
          testChromas.push(hit.peakChroma);
          $("testStatus").textContent = `${testCount} / 3 pulses detected`;
          $("arm").disabled = testCount < 3 || !connected;
          if (testCount >= 3) {
            testing = false;
            laserChromaFloor = laserStrengthFloor(testChromas);
            notify(
              "Three pulses detected. Verify placement, then arm detection.",
            );
          }
        } else if (armed) {
          detectedShots++;
          channel?.send({
            type: "shot",
            ...hit,
            time: hit.time ?? clock,
            image,
          });
        }
      }
    }
  }
  if (performance.now() - lastTelemetry > 1000) {
    const fps = (frameCount * 1000) / (performance.now() - lastTelemetry);
    lastTelemetry = performance.now();
    frameCount = 0;
    $("cameraTelemetry").textContent =
      `${Math.round(fps)} fps · ${detector.color} · ${adaptingUntil ? "ADJUSTING" : armed ? "ARMED" : "disarmed"} · ${detectedShots} live detections · source reference ${lastReferenceAge >= 9999 ? "unavailable" : Math.round(lastReferenceAge) + " ms"}`;
    const motionCounts = Object.entries(detector.reasons)
      .map(([reason, count]) => `${count} ${reason}`)
      .join(", ");
    $("motionFilterStatus").textContent =
      $("motionFilterProfile").value === "off"
        ? "Moving-scene filter off: every colored onset is reported as before."
        : `Moving-scene filter ${$("motionFilterProfile").value} · ${motionCounts || "no rejections"} since last adjustment.${strengthSummary()}`;
    let bright = 0,
      dark = 0,
      n = 0;
    if (mapping)
      for (let i = 0; i < out.data.length; i += 64) {
        n++;
        const r = out.data[i],
          g = out.data[i + 1],
          b = out.data[i + 2];
        if (Math.min(r, g, b) >= 250) bright++;
        if (Math.max(r, g, b) <= 10) dark++;
      }
    channel?.send({
      type: "telemetry",
      width: capture.width,
      height: capture.height,
      color: detector.color,
      threshold: detector.threshold,
      brightPercent: n ? (bright * 100) / n : null,
      darkPercent: n ? (dark * 100) / n : null,
      alignment: alignmentQuality,
      suppressed: detector.suppressed,
      candidates: videoFilter.candidates,
      confirmed: videoFilter.confirmed,
      reasons: combinedReasons(),
      fps,
      referenceAge: lastReferenceAge,
      tests: testCount,
      detections: detectedShots,
      adapting: !!adaptingUntil,
    });
  }
}
// Geometry and pulse qualification survive a transport or browser visibility pause.
let resumeDetection = false;
function pauseDetection(message) {
  cancelResponse(
    "Guided calibration interrupted. Restore camera / connection and retry.",
  );
  videoFilter.reset();
  resumeDetection = resumeDetection || armed;
  ready(false);
  referenceHistory = [];
  notify(message);
}
function restoreConnection() {
  if (document.hidden || !mapping || !baselineDone) return;
  if (!stream?.getVideoTracks().some((track) => track.readyState === "live"))
    return notify("Camera stopped. Enable it again before resuming.");
  refreshSensitivity();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    pauseDetection(
      "Camera page paused. Return here to resume with the same alignment.",
    );
    wakeLock?.release();
  } else {
    restoreConnection();
    navigator.wakeLock
      ?.request("screen")
      .then((lock) => {
        wakeLock = lock;
      })
      .catch(() => {});
  }
});
window.addEventListener("orientationchange", () =>
  invalidate("Orientation changed. Recheck the screen corners."),
);

// A separate heartbeat reports a frozen capture loop instead of silently losing telemetry.
function publishCameraHealth() {
  const track = stream?.getVideoTracks()[0];
  let settings = {};
  try {
    settings = track?.getSettings?.() || {};
  } catch {}
  const report = sanitizeCameraHealth({
    trackState: track?.readyState || "none",
    muted: track?.muted,
    visible: !document.hidden,
    awake: !!wakeLock && !wakeLock.released,
    frameAgeMs: lastCameraFrame
      ? Math.min(60000, performance.now() - lastCameraFrame)
      : null,
    sourceFPS: settings.frameRate,
    settings,
  });
  if (
    track?.readyState === "live" &&
    !document.hidden &&
    (track.muted || report.frameAgeMs === null || report.frameAgeMs > 2500) &&
    !cameraStalled
  ) {
    cameraStalled = true;
    pauseDetection(
      "Camera frames stalled. Alignment retained; resume the preview.",
    );
  }
  $("phoneHealthStatus").textContent =
    cameraAdvisory(report) ||
    (adaptingUntil
      ? "Sensitivity settling — hold fire."
      : armed
        ? "Fresh camera frames · detection armed."
        : "Fresh camera frames · detection paused.");
  $("phoneHealthMetrics").textContent =
    `Last frame ${report.frameAgeMs === null ? "—" : Math.round(report.frameAgeMs) + " ms"} · camera ${report.sourceFPS ?? "—"} fps · screen wake lock ${report.awake ? "held" : "not held"}`;
  cameraControls.tick();
  const busy =
    voiceRunId !== null ||
    !!(
      patternActive ||
      testing ||
      baselineUntil ||
      autoUntil ||
      adaptingUntil
    ) ||
    cameraControls.busy;
  for (const id of [
    "refreshCameraSensitivity",
    "pauseCameraDetection",
    "resumeCameraDetection",
  ])
    $(id).disabled = busy;
  $("resumeCameraPreview").disabled =
    voiceRunId !== null || cameraControls.busy;
  channel?.send({ type: "camera-health", ...report });
}
let cameraHealthTimer = setInterval(publishCameraHealth, 1000);
window.addEventListener("pagehide", () => {
  clearInterval(cameraHealthTimer);
  cameraHealthTimer = null;
});
window.addEventListener("pageshow", () => {
  if (!cameraHealthTimer)
    cameraHealthTimer = setInterval(publishCameraHealth, 1000);
});

// Opened from the operator's QR / full phone link: connect immediately.
if (phonePairKey) $("connect").click();
