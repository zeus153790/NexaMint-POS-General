export function normalizeScannedCode(code: string) {
  return code.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

export function scannedCodeCandidates(code: string) {
  const normalized = normalizeScannedCode(code);
  const candidates = new Set<string>();

  const add = (candidate: string) => {
    const clean = normalizeScannedCode(candidate);
    if (clean) {
      candidates.add(clean.toLowerCase());
    }
  };

  add(normalized);

  if (/^\d{12}$/.test(normalized)) {
    add(`0${normalized}`);
  }

  if (/^0\d{12}$/.test(normalized)) {
    add(normalized.slice(1));
  }

  return [...candidates];
}

export function scannedCodeMatches(value: string | undefined, candidates: string[]) {
  if (!value) {
    return false;
  }

  return candidates.includes(normalizeScannedCode(value).toLowerCase());
}
