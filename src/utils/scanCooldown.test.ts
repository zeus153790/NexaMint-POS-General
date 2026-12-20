import { describe, expect, it } from "vitest";
import {
  CAMERA_SCAN_COOLDOWN_OPTIONS_MS,
  DEFAULT_CAMERA_SCAN_COOLDOWN_MS,
  HARDWARE_SCAN_DEDUPE_MS,
  createScanGate,
  resolveCameraScanCooldownMs
} from "./scanCooldown";

const cameraGate = (cooldownMs: number = DEFAULT_CAMERA_SCAN_COOLDOWN_MS) =>
  createScanGate({ cooldownMs, requireAbsence: true });

describe("camera scan cooldown (continuous mode)", () => {
  it("accepts the first scan and ignores the same code held in frame, even past the cooldown", () => {
    const gate = cameraGate();
    expect(gate.observe("111", 0).status).toBe("accepted");
    // Decoder repeats every frame while the item is held up…
    for (let now = 100; now <= 5000; now += 100) {
      expect(gate.observe("111", now)).toEqual({
        status: "ignored-repeat",
        reason: "still-visible"
      });
    }
  });

  it("ignores decoder flicker: code drops out briefly and returns inside the cooldown", () => {
    const gate = cameraGate();
    expect(gate.observe("111", 0).status).toBe("accepted");
    gate.observe("111", 100);
    // Flicker: unseen for 400ms (> 320ms absence), then detected again at
    // 500ms — the old rule re-added here; the 1200ms cooldown must not.
    gate.noteAbsent(500);
    expect(gate.observe("111", 500)).toEqual({
      status: "ignored-repeat",
      reason: "cooldown"
    });
  });

  it("accepts the same code again after it leaves the frame and the cooldown elapses", () => {
    const gate = cameraGate();
    expect(gate.observe("111", 0).status).toBe("accepted");
    gate.noteAbsent(1000);
    expect(gate.observe("111", 1200).status).toBe("accepted");
  });

  it("does not auto-add on cooldown expiry if the too-fast return is held in frame", () => {
    const gate = cameraGate();
    expect(gate.observe("111", 0).status).toBe("accepted");
    gate.noteAbsent(500);
    expect(gate.observe("111", 500).status).toBe("ignored-repeat");
    // Held continuously from 500ms through and past the 1200ms expiry.
    for (let now = 600; now <= 3000; now += 100) {
      expect(gate.observe("111", now).status).toBe("ignored-repeat");
    }
    // Moving it away and presenting again works.
    gate.noteAbsent(3400);
    expect(gate.observe("111", 3400).status).toBe("accepted");
  });

  it("accepts a different barcode immediately, inside another code's cooldown", () => {
    const gate = cameraGate();
    expect(gate.observe("111", 0).status).toBe("accepted");
    expect(gate.observe("222", 50).status).toBe("accepted");
    expect(gate.observe("333", 60).status).toBe("accepted");
  });

  it("with cooldown Off, re-arms on leaves-frame alone (previous behaviour)", () => {
    const gate = cameraGate(0);
    expect(gate.observe("111", 0).status).toBe("accepted");
    expect(gate.observe("111", 100).status).toBe("ignored-repeat");
    gate.noteAbsent(500);
    expect(gate.observe("111", 500).status).toBe("accepted");
  });

  it("honours the 0.8s and 2s options", () => {
    const fast = cameraGate(800);
    expect(fast.observe("111", 0).status).toBe("accepted");
    fast.noteAbsent(700);
    expect(fast.observe("111", 799).status).toBe("ignored-repeat");
    fast.noteAbsent(1200);
    expect(fast.observe("111", 1200).status).toBe("accepted");

    const slow = cameraGate(2000);
    expect(slow.observe("111", 0).status).toBe("accepted");
    slow.noteAbsent(1500);
    expect(slow.observe("111", 1500).status).toBe("ignored-repeat");
    slow.noteAbsent(2000);
    expect(slow.observe("111", 2000).status).toBe("accepted");
  });

  it("applies a changed cooldown to the next presentation", () => {
    const gate = cameraGate(2000);
    expect(gate.observe("111", 0).status).toBe("accepted");
    gate.setCooldownMs(800);
    gate.noteAbsent(900);
    expect(gate.observe("111", 900).status).toBe("accepted");
  });

  it("reset clears the accepted code so reopening the scanner scans fresh", () => {
    const gate = cameraGate();
    expect(gate.observe("111", 0).status).toBe("accepted");
    gate.reset();
    expect(gate.observe("111", 10).status).toBe("accepted");
  });
});

describe("hardware scanner dedupe", () => {
  it("dedupes the same code inside 300ms and accepts it after", () => {
    const gate = createScanGate({ cooldownMs: HARDWARE_SCAN_DEDUPE_MS });
    expect(HARDWARE_SCAN_DEDUPE_MS).toBe(300);
    expect(gate.observe("111", 0).status).toBe("accepted");
    expect(gate.observe("111", 180)).toEqual({
      status: "ignored-repeat",
      reason: "cooldown"
    });
    expect(gate.observe("111", 299).status).toBe("ignored-repeat");
    expect(gate.observe("111", 300).status).toBe("accepted");
  });

  it("accepts a different code immediately", () => {
    const gate = createScanGate({ cooldownMs: HARDWARE_SCAN_DEDUPE_MS });
    expect(gate.observe("111", 0).status).toBe("accepted");
    expect(gate.observe("222", 10).status).toBe("accepted");
  });
});

describe("camera cooldown setting resolution", () => {
  it("defaults to 1200ms and offers Off / 0.8s / 1.2s / 2s", () => {
    expect(DEFAULT_CAMERA_SCAN_COOLDOWN_MS).toBe(1200);
    expect([...CAMERA_SCAN_COOLDOWN_OPTIONS_MS]).toEqual([0, 800, 1200, 2000]);
  });

  it("keeps stored valid values and falls back on anything else", () => {
    expect(resolveCameraScanCooldownMs("0")).toBe(0);
    expect(resolveCameraScanCooldownMs("800")).toBe(800);
    expect(resolveCameraScanCooldownMs(2000)).toBe(2000);
    expect(resolveCameraScanCooldownMs(null)).toBe(1200);
    expect(resolveCameraScanCooldownMs("garbage")).toBe(1200);
    expect(resolveCameraScanCooldownMs(999)).toBe(1200);
    expect(resolveCameraScanCooldownMs(undefined)).toBe(1200);
  });
});
