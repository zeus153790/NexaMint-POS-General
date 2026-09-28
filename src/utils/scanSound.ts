type ScanSoundKind = "success" | "error";

type WindowWithWebkitAudio = Window &
  typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };

let audioContext: AudioContext | null = null;
let audioPrimed = false;

function getAudioContext() {
  if (typeof window === "undefined") {
    return null;
  }

  const audioWindow = window as WindowWithWebkitAudio;
  const AudioContextConstructor = audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
  if (!AudioContextConstructor) {
    return null;
  }

  audioContext ??= new AudioContextConstructor();
  return audioContext;
}

function playTone(context: AudioContext, frequency: number, startAt: number, duration: number, volume: number) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = "square";
  oscillator.frequency.setValueAtTime(frequency, startAt);
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.exponentialRampToValueAtTime(volume, startAt + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startAt);
  oscillator.stop(startAt + duration + 0.015);
}

export async function primeScanSound() {
  try {
    const context = getAudioContext();
    if (!context) {
      return false;
    }

    if (context.state === "suspended") {
      await context.resume();
    }

    if (context.state !== "running") {
      return false;
    }

    if (audioPrimed) {
      return true;
    }

    // Starting a near-silent oscillator in the user gesture reliably unlocks Web
    // Audio on Chromium and Safari; a silent buffer alone is ignored on some builds.
    const gain = context.createGain();
    const oscillator = context.createOscillator();
    gain.gain.setValueAtTime(0.00001, context.currentTime);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(context.currentTime);
    oscillator.stop(context.currentTime + 0.01);
    audioPrimed = true;
    return true;
  } catch {
    // Some browsers block audio until a later user gesture.
    return false;
  }
}

export async function playScanSound(kind: ScanSoundKind = "success") {
  try {
    navigator.vibrate?.(kind === "success" ? 35 : [30, 40, 30]);
    const context = getAudioContext();
    if (!context) {
      return;
    }

    if (context.state === "suspended") {
      await context.resume();
    }

    if (context.state !== "running") {
      return;
    }

    const now = context.currentTime;
    if (kind === "success") {
      playTone(context, 1568, now, 0.1, 0.56);
      playTone(context, 2093, now + 0.06, 0.09, 0.44);
      return;
    }

    playTone(context, 392, now, 0.11, 0.3);
    playTone(context, 262, now + 0.13, 0.13, 0.24);
  } catch {
    // Audio feedback is helpful but should never block the selling flow.
  }
}
