import { test, expect } from "@playwright/test";
import { once } from "node:events";
import { createRangeServer } from "../../server.js";

for (const separate of [false, true])
  test(`Guided response calibration (${separate ? "projector" : "single window"})`, async ({
    page,
    context,
  }) => {
    test.setTimeout(150000);
    const { server, wss } = createRangeServer({
      adminToken: "browser-test-only",
    });
    const peers = new Map();
    wss.on("connection", (ws) =>
      ws.on("message", (raw) => {
        const m = JSON.parse(raw);
        if (m.type === "join") peers.set(m.role, ws);
      }),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const phone = await context.newPage();
    let projector;
    const errors = [];
    phone.on("pageerror", (e) => errors.push(e.message));
    try {
      await page.goto(`${origin}/#host=browser-test-only`);
      await expect(page.locator("#pairCode")).not.toContainText("—");
      const code = await page.locator("#pairCode").textContent();
      if (separate) {
        const popup = page.waitForEvent("popup");
        await page.locator("#openProjector").click();
        projector = await popup;
        await expect(page.locator("#notice")).toContainText("Projector ready");
      }
      await page.locator("[data-tab=camera]").click();

      await phone.addInitScript(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 960;
        canvas.height = 540;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        let source = null,
          pulseFrame = 0;
        // Explicit frame requests keep the synthetic source deterministic in headless Chromium.
        const stream = canvas.captureStream(0);
        const track = stream.getVideoTracks()[0];
        window.testPulse = false;
        window.exposureState = {
          exposureMode: "continuous",
          exposureTime: 400,
          iso: 100,
        };
        window.exposureWrites = [];
        const nativeCaps = track.getCapabilities.bind(track);
        const nativeSettings = track.getSettings.bind(track);
        track.getCapabilities = () => ({
          ...nativeCaps(),
          ...(window.exposureMock
            ? {
                exposureMode: ["continuous", "manual"],
                exposureTime: { min: 10, max: 1000, step: 10 },
                iso: { min: 100, max: 800, step: 100 },
              }
            : {}),
        });
        track.getSettings = () => ({
          ...nativeSettings(),
          ...(window.exposureMock ? window.exposureState : {}),
        });
        track.applyConstraints = async ({ advanced = [] }) => {
          window.exposureWrites.push(...advanced);
          if (!window.ignoreExposureSettings)
            for (const patch of advanced)
              Object.assign(window.exposureState, patch);
        };
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = class extends NativeWebSocket {
          constructor(...args) {
            super(...args);
            this.addEventListener("message", async (e) => {
              const m = JSON.parse(e.data);
              if (m.type === "reference") {
                const image = new Image();
                image.src = m.image;
                await image.decode();
                source = image;
              }
            });
          }
        };
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
          value: async () => stream,
        });
        Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
          value: async () => [],
        });
        setInterval(() => {
          ctx.fillStyle = "#202020";
          ctx.fillRect(0, 0, 960, 540);
          if (source) {
            ctx.save();
            if (window.exposureMock && !window.ignoreExposureImage)
              ctx.filter = `brightness(${window.exposureState.exposureTime / 400})`;
            ctx.drawImage(source, 0, 0, 960, 540);
            ctx.restore();
          }
          if (window.cameraNoise) {
            // Noisy auto-exposure: blocks whose red level changes every frame.
            for (let y = 0; y < 540; y += 27)
              for (let x = 0; x < 960; x += 48) {
                ctx.fillStyle = `rgba(255,0,0,${Math.random() * 0.09})`;
                ctx.fillRect(x, y, 48, 27);
              }
          }
          if (window.testPulse) {
            ctx.fillStyle = "#ff1010";
            const point = window.pulsePosition || [42, 42];
            // Hold onset for capture, then move well beyond the former tracking
            // radius and draw a long tail. This must still count as one pulse.
            const shift = window.streakPulses && pulseFrame++ >= 4 ? 180 : 0;
            ctx.fillRect(point[0] + shift, point[1], 8, 8);
            if (shift) ctx.fillRect(point[0] + shift, point[1] + 20, 220, 4);
          } else pulseFrame = 0;
          track.requestFrame();
        }, 20);
      });
      await phone.goto(`${origin}/phone#code=${code}`);
      await phone.evaluate(
        (enabled) => (window.exposureMock = enabled),
        separate,
      );
      await phone.evaluate(() => (window.streakPulses = true));
      const pulse = async (gap = 650) => {
        await phone.evaluate(() => (window.testPulse = true));
        await phone.waitForTimeout(400);
        await phone.evaluate(() => (window.testPulse = false));
        await phone.waitForTimeout(gap);
      };
      // One tap: connect, camera, automatic alignment and guided calibration.
      await phone.locator("#setupStart").click();
      await expect(phone.locator("#setupStart")).toBeDisabled();
      await expect(
        (projector || page).locator(separate ? "#pattern" : "#calibration"),
      ).toBeVisible();
      await expect(phone.locator("#alignmentStatus")).toContainText(
        "Automatically aligned",
      );
      await expect(phone.locator("#cornerStatus")).toContainText("aligned");
      // A stray tap on the preview cannot discard the alignment.
      await phone.locator("#alignmentViewport").click();
      await expect(phone.locator("#alignmentStatus")).toContainText(
        "Preview locked",
      );
      await expect(phone.locator("#cornerStatus")).toContainText("aligned");
      if (!separate) {
        // The dark background measures noisier than the chart (an unlocked
        // camera adapting): calibration re-measures, then raises the
        // threshold instead of stopping.
        await expect(phone.locator("#responseStatus")).toContainText(
          "Step 2/4: dark",
          { timeout: 30000 },
        );
        await phone.evaluate(() => (window.cameraNoise = true));
        await expect(phone.locator("#responseStatus")).toContainText(
          "measuring again (1/2)",
          { timeout: 15000 },
        );
        await expect(phone.locator("#responseStatus")).toContainText(
          "dark: fire exactly 3",
          { timeout: 20000 },
        );
        await phone.evaluate(() => (window.cameraNoise = false));
        await expect(phone.locator("#responseReport")).toContainText(
          "Threshold raised",
        );
        // Too few pulses: after a pause the background retries by itself with a
        // lower threshold. No confirmation tap exists any more.
        await expect(phone.locator("#responseStatus")).toContainText(
          "dark: fire exactly 3",
          { timeout: 30000 },
        );
        await pulse();
        await expect(phone.locator("#responseStatus")).toContainText(
          "retained",
          { timeout: 15000 },
        );
        await expect(phone.locator("#arm")).toBeDisabled();
      }
      for (const background of ["dark", "gray", "bright"]) {
        await expect(phone.locator("#responseStatus")).toContainText(
          `${background}: fire exactly 3`,
          { timeout: 30000 },
        );
        if (!separate && background === "gray") {
          // A fourth detection restarts this background automatically.
          for (let i = 0; i < 4; i++) await pulse(250);
          await expect(phone.locator("#responseStatus")).toContainText(
            "gray retained",
          );
          await expect(phone.locator("#arm")).toBeDisabled();
          await expect(phone.locator("#responseStatus")).toContainText(
            "gray: fire exactly 3",
            { timeout: 10000 },
          );
        }
        for (let i = 0; i < 3; i++) await pulse(i < 2 ? 650 : 300);
        await expect(phone.locator("#responseStatus")).toContainText(
          "detected 3/3",
        );
        if (!separate && background === "dark") {
          // A detection within 2 seconds of the third pulse is not accepted.
          await pulse(0);
          await expect(phone.locator("#responseStatus")).toContainText(
            "Unexpected detection within 2 seconds",
          );
          await expect(phone.locator("#responseStatus")).toContainText(
            "dark: fire exactly 3",
            { timeout: 10000 },
          );
          for (let i = 0; i < 3; i++) await pulse(i < 2 ? 650 : 0);
        }
      }
      await expect(phone.locator("#responseStatus")).toContainText(
        "Calibration complete",
        { timeout: 8000 },
      );
      if (separate) {
        const state = await phone.evaluate(() => ({
          settings: window.exposureState,
          writes: window.exposureWrites,
        }));
        expect(state.settings.exposureMode).toBe("manual");
        expect(state.settings.exposureTime).toBeLessThan(400);
        expect(state.writes.length).toBeGreaterThan(0);
        await expect(phone.locator("#responseReport")).toContainText(
          "Manual exposure confirmed",
        );
        await expect(phone.locator("#responseReport")).toContainText(
          "Verified video brightness floor",
        );
      } else {
        await expect(phone.locator("#responseReport")).toContainText(
          "Automatic exposure unavailable",
        );
      }
      // Verified pulses set the minimum laser strength for live shots.
      await expect(phone.locator("#responseReport")).toContainText(
        "Laser strength floor",
      );
      // Armed and back on the range without touching the phone.
      await expect(phone.locator("#arm")).toHaveText("Detection armed");
      await expect(page.locator("#connection")).toHaveText("Camera calibrated");
      await expect(
        (projector || page).locator(separate ? "#pattern" : "#calibration"),
      ).toBeHidden();
      await expect(phone.locator("#setupStart")).toHaveText("Run setup again");
      await expect(phone.locator('[data-stage="armed"]')).toHaveClass("done");
      await phone.locator("#manualSetup").evaluate((d) => (d.open = true));
      await phone.locator("#responseStart").click();
      await phone.locator("#responseCancel").click();
      await expect(phone.locator("#responseStatus")).toContainText("Cancelled");
      await expect(phone.locator("#arm")).toBeDisabled();
      if (separate) {
        // A driver may claim success but deliver unchanged pixels. Do not qualify it.
        await phone.evaluate(() => {
          window.exposureState.exposureTime = 400;
          window.ignoreExposureImage = true;
        });
        await phone.locator("#responseStart").click();
        await expect(phone.locator("#responseStatus")).toContainText(
          "chart did not respond",
          { timeout: 25000 },
        );
        await expect(phone.locator("#arm")).toBeDisabled();
        // Ignoring the constraint entirely must also fail read-back verification.
        await phone.evaluate(() => {
          window.exposureState.exposureTime = 400;
          window.ignoreExposureSettings = true;
          window.ignoreExposureImage = false;
        });
        await phone.locator("#responseStart").click();
        await expect(phone.locator("#responseStatus")).toContainText(
          "Browser did not confirm",
          { timeout: 15000 },
        );
        await expect(phone.locator("#arm")).toBeDisabled();
      }
      expect(errors).toEqual([]);
    } finally {
      await projector?.close();
      await phone.close();
      await page.goto("about:blank");
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => server.close(resolve));
    }
  });
