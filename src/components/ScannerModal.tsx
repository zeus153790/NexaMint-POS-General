import { useEffect, useId, useRef, useState } from "react";
import { Keyboard, ScanLine, X } from "lucide-react";
import { normalizeScannedCode } from "../utils/scanner";

interface ScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (code: string) => void;
  title?: string;
  manualPlaceholder?: string;
  manualActionLabel?: string;
  continuous?: boolean;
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

function cameraErrorMessage(caught: unknown) {
  const message = caught instanceof Error ? caught.message : String(caught || "");
  const lower = message.toLowerCase();

  if (lower.includes("permission") || lower.includes("notallowed")) {
    return "Camera permission is blocked. Allow camera access in the browser, then try Scan again.";
  }

  if (lower.includes("notfound") || lower.includes("no camera")) {
    return "No camera was found on this device. Use hardware scanner or manual code.";
  }

  if (lower.includes("notreadable") || lower.includes("track start")) {
    return "Camera is already being used by another app or browser tab. Close the other camera app, then try again.";
  }

  if (lower.includes("secure") || lower.includes("insecure")) {
    return "Camera needs localhost or HTTPS. Open the POS from localhost/HTTPS, then try again.";
  }

  if (lower.includes("overconstrained") || lower.includes("constraint")) {
    return "This camera does not support the requested scan settings. Try again or use hardware scanner/manual code.";
  }

  return `Camera scanner could not start. ${message || "Use hardware scanner/manual code."}`;
}

function stopMediaStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

export function ScannerModal({
  open,
  onClose,
  onScan,
  title = "Scan item",
  manualPlaceholder = "Type SKU, QR, or barcode",
  manualActionLabel = "Add",
  continuous = false
}: ScannerModalProps) {
  const readerId = useId().replace(/:/g, "");
  const html5ReaderId = `${readerId}-html5`;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nativeStreamRef = useRef<MediaStream | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const scannerRef = useRef<Html5Scanner | null>(null);
  const didScanRef = useRef(false);
  const visibleCodeRef = useRef({ code: "", lastSeenAt: 0 });
  const lastDeliveredRef = useRef({ code: "", at: 0 });
  const onScanRef = useRef(onScan);
  const onCloseRef = useRef(onClose);
  const [manualCode, setManualCode] = useState("");
  const [error, setError] = useState("");
  const [cameraMode, setCameraMode] = useState<"idle" | "native" | "html5">("idle");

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
    visibleCodeRef.current = { code: "", lastSeenAt: 0 };
    lastDeliveredRef.current = { code: "", at: 0 };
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
      const now = performance.now();
      if (now - visibleCodeRef.current.lastSeenAt > 320) {
        visibleCodeRef.current = { code: "", lastSeenAt: 0 };
      }
    };

    const handleDecodedText = (decodedText: string) => {
      const code = normalizeScannedCode(decodedText);
      if (!code || (!continuous && didScanRef.current)) {
        return;
      }

      const now = performance.now();
      const sameCodeStillVisible =
        visibleCodeRef.current.code === code && now - visibleCodeRef.current.lastSeenAt < 320;
      visibleCodeRef.current = { code, lastSeenAt: now };

      // Camera decoders report the same code on many successive frames. A code can
      // be scanned again as soon as it leaves the viewfinder and returns, including
      // when two units with the same barcode are sold back-to-back.
      if (continuous && sameCodeStillVisible) {
        return;
      }

      if (lastDeliveredRef.current.code === code && now - lastDeliveredRef.current.at < 160) {
        return;
      }

      lastDeliveredRef.current = { code, at: now };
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
        setError(cameraErrorMessage(lastError));
      }
    };

    startScanner();

    return () => {
      cancelled = true;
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
    onScanRef.current(code);
    setManualCode("");
    if (!continuous) {
      onCloseRef.current();
    }
  };

  return (
    <div className="modal-backdrop">
      <section className="scanner-modal" role="dialog" aria-modal="true" aria-label="Camera scanner">
        <header>
          <div>
            <ScanLine size={20} />
            <strong>{title}</strong>
          </div>
          <button type="button" onClick={onClose} title="Close scanner">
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
        </div>
        {error && <p className="scanner-error">{error}</p>}
        {continuous && !error && <p className="scanner-error scanner-live">Scanner stays open. Keep scanning items, then close when finished.</p>}
        <label className="manual-code">
          <Keyboard size={18} />
          <input
            value={manualCode}
            onChange={(event) => setManualCode(event.target.value)}
            placeholder={manualPlaceholder}
          />
          <button type="button" onClick={submitManualCode}>
            {manualActionLabel}
          </button>
        </label>
      </section>
    </div>
  );
}
