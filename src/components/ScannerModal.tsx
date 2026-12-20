import { useEffect, useId, useRef, useState } from "react";
import { Check, Keyboard, ScanLine, X } from "lucide-react";
import { normalizeScannedCode } from "../utils/scanner";
import {
  createScanGate,
  getCameraScanCooldownMs,
  saveCameraScanCooldownMs,
  type CameraScanCooldownMs,
  type ScanGate
} from "../utils/scanCooldown";
import { ScanCooldownSetting } from "./ScanCooldownSetting";
import { createTranslator, type Translator } from "../i18n/strings";
import { useLanguageStore, useT } from "../i18n/language";

export interface ScannerCartSummary {
  itemCount: number;
  totalLabel: string;
  lastItemName?: string;
  lastItemQuantity?: string;
}

interface ScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (code: string) => void;
  title?: string;
  manualPlaceholder?: string;
  manualActionLabel?: string;
  continuous?: boolean;
  /** Sell-screen cart strip so the cashier sees the running sale without closing the scanner. */
  cartSummary?: ScannerCartSummary;
}

type BarcodeDetectorResult = {
  rawValue?: string;
};

type BarcodeDetectorInstance = {
  detect: (source: HTMLVideoElement) => Promise<BarcodeDetectorResult[]>;
};

type BarcodeDetectorConstructor = {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<string[]>;
};

type Html5Scanner = {
  stop: () => Promise<void>;
  clear: () => void;
  isScanning: boolean;
};

const nativeBarcodeFormats = [
  "qr_code",
  "data_matrix",
  "pdf417",
  "aztec",
  "ean_13",
  "ean_8",
  "upc_a",
  "upc_e",
  "code_128",
  "code_39",
  "code_93",
  "itf",
  "codabar"
];

const cameraScanConfig = {
  fps: 18,
  disableFlip: true,
  qrbox: (viewfinderWidth: number, viewfinderHeight: number) => ({
    width: Math.max(220, Math.min(Math.floor(viewfinderWidth * 0.82), 420)),
    height: Math.max(150, Math.min(Math.floor(viewfinderHeight * 0.48), 260))
  })
};

function cameraErrorMessage(caught: unknown, t: Translator) {
  const message = caught instanceof Error ? caught.message : String(caught || "");
  const lower = message.toLowerCase();

  if (lower.includes("permission") || lower.includes("notallowed")) {
    return t("scanner.permissionBlocked");
  }

  if (lower.includes("notfound") || lower.includes("no camera")) {
    return t("scanner.noCamera");
  }

  if (lower.includes("notreadable") || lower.includes("track start")) {
    return t("scanner.cameraBusy");
  }

  if (lower.includes("secure") || lower.includes("insecure")) {
    return t("scanner.needsHttps");
  }

  if (lower.includes("overconstrained") || lower.includes("constraint")) {
    return t("scanner.unsupportedSettings");
  }

  return t("scanner.couldNotStart", { message: message || t("scanner.useManualCode") });
}

function stopMediaStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

export function ScannerModal({
  open,
  onClose,
  onScan,
  title,
  manualPlaceholder,
  manualActionLabel,
  continuous = false,
  cartSummary
}: ScannerModalProps) {
  const t = useT();
  const heading = title ?? t("scanner.title");
  const placeholder = manualPlaceholder ?? t("scanner.manualPlaceholder");
  const actionLabel = manualActionLabel ?? t("sell.add");
  const readerId = useId().replace(/:/g, "");
  const html5ReaderId = `${readerId}-html5`;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nativeStreamRef = useRef<MediaStream | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const scannerRef = useRef<Html5Scanner | null>(null);
  const didScanRef = useRef(false);
  // Shared same-code gate: leaves-frame re-arm + per-device cooldown, so
  // decoder flicker cannot re-add an item still in the cashier's hand.
  const gateRef = useRef<ScanGate | null>(null);
  gateRef.current ??= createScanGate({
    cooldownMs: getCameraScanCooldownMs(),
    requireAbsence: true
  });
  const hintTimeoutRef = useRef<number | null>(null);
  const onScanRef = useRef(onScan);
  const onCloseRef = useRef(onClose);
  const [manualCode, setManualCode] = useState("");
  const [error, setError] = useState("");
  const [cameraMode, setCameraMode] = useState<"idle" | "native" | "html5">("idle");
  const [cooldownMs, setCooldownMs] = useState<CameraScanCooldownMs>(() => getCameraScanCooldownMs());
  const [flashKey, setFlashKey] = useState(0);
  const [showSameItemHint, setShowSameItemHint] = useState(false);

  const flashAccepted = () => {
    // Visual half of the accepted-scan feedback; the beep + vibrate come from
    // the caller's playScanSound on the delivered scan.
    setFlashKey((key) => key + 1);
    setShowSameItemHint(false);
  };

  const changeCooldown = (next: CameraScanCooldownMs) => {
    setCooldownMs(next);
    saveCameraScanCooldownMs(next);
    gateRef.current?.setCooldownMs(next);
  };

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }

    let cancelled = false;
    didScanRef.current = false;
    // Re-read the per-device setting on every open: it may have been changed
    // in Settings since this modal last mounted.
    const savedCooldownMs = getCameraScanCooldownMs();
    setCooldownMs(savedCooldownMs);
    gateRef.current?.reset();
    gateRef.current?.setCooldownMs(savedCooldownMs);
    setShowSameItemHint(false);
    setError("");
    setCameraMode("idle");

    const stopNativeCamera = () => {
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }

      const video = videoRef.current;
      if (video) {
        video.pause();
        video.srcObject = null;
      }

      stopMediaStream(nativeStreamRef.current);
      nativeStreamRef.current = null;
    };

    const clearVisibleCodeWhenAbsent = () => {
      gateRef.current?.noteAbsent(performance.now());
    };

    const handleDecodedText = (decodedText: string) => {
      const code = normalizeScannedCode(decodedText);
      if (!code || (!continuous && didScanRef.current)) {
        return;
      }

      if (continuous) {
        const decision = gateRef.current?.observe(code, performance.now());
        if (decision?.status === "ignored-repeat") {
          // Only a too-fast return earns a hint; the same code simply held
          // in frame is normal decoder repetition and stays silent.
          if (decision.reason === "cooldown") {
            setShowSameItemHint(true);
            if (hintTimeoutRef.current !== null) {
              window.clearTimeout(hintTimeoutRef.current);
            }
            hintTimeoutRef.current = window.setTimeout(() => setShowSameItemHint(false), 2000);
          }
          return;
        }
      }

      flashAccepted();
      onScanRef.current(code);

      if (!continuous) {
        didScanRef.current = true;
        onCloseRef.current();
      }
    };

    const openNativeStream = async () => {
      if (!window.isSecureContext) {
        throw new Error("Camera access requires a secure browser context.");
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("This browser does not expose camera access.");
      }

      const attempts: MediaStreamConstraints[] = [
        {
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }
        },
        {
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }
        },
        { video: true }
      ];
      let lastError: unknown;

      for (const constraints of attempts) {
        try {
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (caught) {
          lastError = caught;
        }
      }

      throw lastError ?? new Error("Camera stream could not start.");
    };

    const startNativeScanner = async () => {
      const BarcodeDetector = (window as Window & { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
      if (!BarcodeDetector) {
        throw new Error("Native BarcodeDetector is not available in this browser.");
      }

      const supportedFormats = await BarcodeDetector.getSupportedFormats?.().catch(() => nativeBarcodeFormats);
      const formats = supportedFormats?.length
        ? nativeBarcodeFormats.filter((format) => supportedFormats.includes(format))
        : nativeBarcodeFormats;
      const detector = new BarcodeDetector({ formats: formats.length ? formats : undefined });
      const stream = await openNativeStream();
      const video = videoRef.current;

      if (!video) {
        stopMediaStream(stream);
        throw new Error("Scanner video element was not ready.");
      }

      nativeStreamRef.current = stream;
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();

      if (cancelled) {
        stopNativeCamera();
        return;
      }

      setCameraMode("native");

      let detecting = false;
      let lastScanAt = 0;
      const scanLoop = () => {
        if (cancelled || (!continuous && didScanRef.current)) {
          return;
        }

        const now = performance.now();
        if (!detecting && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && now - lastScanAt > 90) {
          detecting = true;
          lastScanAt = now;
          detector
            .detect(video)
            .then((codes) => {
              const rawValue = codes.find((code) => normalizeScannedCode(code.rawValue ?? ""))?.rawValue;
              if (rawValue) {
                handleDecodedText(rawValue);
              } else {
                clearVisibleCodeWhenAbsent();
              }
            })
            .catch(() => undefined)
            .finally(() => {
              detecting = false;
              if (!cancelled && (continuous || !didScanRef.current)) {
                animationFrameRef.current = window.requestAnimationFrame(scanLoop);
              }
            });
          return;
        }

        animationFrameRef.current = window.requestAnimationFrame(scanLoop);
      };

      animationFrameRef.current = window.requestAnimationFrame(scanLoop);
    };

    const startHtml5Scanner = async () => {
      const { Html5Qrcode, Html5QrcodeSupportedFormats } = await import("html5-qrcode");
      if (cancelled) {
        return;
      }

      const scanner = new Html5Qrcode(html5ReaderId, {
        verbose: false,
        formatsToSupport: [
          Html5QrcodeSupportedFormats.QR_CODE,
          Html5QrcodeSupportedFormats.DATA_MATRIX,
          Html5QrcodeSupportedFormats.PDF_417,
          Html5QrcodeSupportedFormats.AZTEC,
          Html5QrcodeSupportedFormats.EAN_13,
          Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.UPC_A,
          Html5QrcodeSupportedFormats.UPC_E,
          Html5QrcodeSupportedFormats.CODE_128,
          Html5QrcodeSupportedFormats.CODE_39,
          Html5QrcodeSupportedFormats.CODE_93,
          Html5QrcodeSupportedFormats.ITF,
          Html5QrcodeSupportedFormats.CODABAR
        ],
        useBarCodeDetectorIfSupported: true,
        experimentalFeatures: {
          useBarCodeDetectorIfSupported: true
        }
      });
      scannerRef.current = scanner;
      setCameraMode("html5");

      const attempts: Array<string | MediaTrackConstraints> = [
        { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        { width: { ideal: 1280 }, height: { ideal: 720 } },
        {}
      ];
      let lastError: unknown;

      for (const source of attempts) {
        if (cancelled) {
          return;
        }

        try {
          await scanner.start(source, cameraScanConfig, handleDecodedText, clearVisibleCodeWhenAbsent);
          return;
        } catch (caught) {
          lastError = caught;
        }
      }

      const cameras = await Html5Qrcode.getCameras().catch(() => []);
      for (const camera of cameras) {
        if (cancelled) {
          return;
        }

        try {
          await scanner.start(camera.id, cameraScanConfig, handleDecodedText, clearVisibleCodeWhenAbsent);
          return;
        } catch (caught) {
          lastError = caught;
        }
      }

      throw lastError ?? new Error("Fallback scanner could not start.");
    };

    const startScanner = async () => {
      let lastError: unknown;

      try {
        await startNativeScanner();
        return;
      } catch (caught) {
        lastError = caught;
        stopNativeCamera();
      }

      try {
        await startHtml5Scanner();
        return;
      } catch (caught) {
        lastError = caught;
      }

      if (!cancelled) {
        setCameraMode("idle");
        setError(cameraErrorMessage(lastError, createTranslator(useLanguageStore.getState().language)));
      }
    };

    startScanner();

    return () => {
      cancelled = true;
      if (hintTimeoutRef.current !== null) {
        window.clearTimeout(hintTimeoutRef.current);
        hintTimeoutRef.current = null;
      }
      stopNativeCamera();
      const scanner = scannerRef.current;
      if (scanner?.isScanning) {
        scanner.stop().then(() => scanner.clear()).catch(() => undefined);
      }
      scannerRef.current = null;
      setCameraMode("idle");
    };
  }, [continuous, html5ReaderId, open]);

  if (!open) {
    return null;
  }

  const submitManualCode = () => {
    const code = normalizeScannedCode(manualCode);
    if (!code) {
      return;
    }
    // Manual entry is always intentional: no cooldown, quantity + unchanged.
    flashAccepted();
    onScanRef.current(code);
    setManualCode("");
    if (!continuous) {
      onCloseRef.current();
    }
  };

  return (
    <div className="modal-backdrop">
      <section className="scanner-modal" role="dialog" aria-modal="true" aria-label={t("scanner.cameraScanner")}>
        <header>
          <div>
            <ScanLine size={20} />
            <strong>{heading}</strong>
          </div>
          <button type="button" onClick={onClose} title={t("scanner.close")} aria-label={t("scanner.close")}>
            <X size={18} />
          </button>
        </header>
        <div className="scanner-reader">
          <video
            ref={videoRef}
            className={`scanner-video ${cameraMode === "native" ? "" : "scanner-hidden"}`}
            autoPlay
            muted
            playsInline
          />
          <div id={html5ReaderId} className={`scanner-html5 ${cameraMode === "native" ? "scanner-hidden" : ""}`} />
          {flashKey > 0 && (
            <div key={flashKey} className="scanner-flash" aria-hidden="true">
              <span>
                <Check size={18} />
                {t("scanner.accepted")}
              </span>
            </div>
          )}
        </div>
        {cartSummary && (
          <div className="scanner-cart-strip" role="status">
            <strong>
              {t("scanner.cartStrip", { count: cartSummary.itemCount, total: cartSummary.totalLabel })}
            </strong>
            {cartSummary.lastItemName && (
              <span>
                {t("scanner.lastItem", {
                  name: cartSummary.lastItemName,
                  quantity: cartSummary.lastItemQuantity ?? "1"
                })}
              </span>
            )}
          </div>
        )}
        {error && <p className="scanner-error">{error}</p>}
        {continuous && !error && showSameItemHint && (
          <p className="scanner-error scanner-same-item-hint" role="status">
            {t("scanner.sameItemWait")}
          </p>
        )}
        {continuous && !error && !showSameItemHint && (
          <p className="scanner-error scanner-live">{t("scanner.staysOpen")}</p>
        )}
        {continuous && (
          <ScanCooldownSetting value={cooldownMs} onChange={changeCooldown} compact />
        )}
        <label className="manual-code">
          <Keyboard size={18} />
          <input
            value={manualCode}
            onChange={(event) => setManualCode(event.target.value)}
            placeholder={placeholder}
          />
          <button type="button" onClick={submitManualCode}>
            {actionLabel}
          </button>
        </label>
      </section>
    </div>
  );
}
