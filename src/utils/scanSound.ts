type ScanSoundKind = "success" | "error";

type WindowWithWebkitAudio = Window &
  typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };

let audioContext: AudioContext | null = null;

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

export async function playScanSound(kind: ScanSoundKind = "success") {
  try {
    const context = getAudioContext();
    if (!context) {
      return;
    }

    if (context.state === "suspended") {
      await context.resume();
    }

    const now = context.currentTime;
    if (kind === "success") {
      playTone(context, 1568, now, 0.09, 0.16);
      playTone(context, 2093, now + 0.055, 0.08, 0.13);
      return;
    }

    playTone(context, 392, now, 0.1, 0.12);
    playTone(context, 262, now + 0.12, 0.12, 0.1);
  } catch {
    // Audio feedback is helpful but should never block the selling flow.
  }
}
