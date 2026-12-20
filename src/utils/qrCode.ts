/**
 * Minimal QR Code encoder (ISO/IEC 18004), byte mode, error-correction
 * level M, versions 1-40. Written for this POS so wallet payment QRs and
 * receipt QRs render with no extra dependency in the bundle.
 *
 * Byte mode covers every payload we render (EMV/MMQR strings, KBZPay/Wave
 * payloads, transaction numbers) including UTF-8. Level M (~15% recovery)
 * is the usual choice for screen-displayed and printed codes.
 */

// EC codewords per block and block count for level M, index = version
// (index 0 unused). From the ISO 18004 error-correction table.
const ECC_CODEWORDS_PER_BLOCK_M = [
  -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28
];
const NUM_BLOCKS_M = [
  -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20,
  21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49
];
// Alignment pattern centre coordinates per version (ISO 18004 Annex E).
const ALIGNMENT_CENTERS: number[][] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
  [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122],
  [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134],
  [6, 34, 60, 86, 112, 138],
  [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150],
  [6, 24, 50, 76, 102, 128, 154],
  [6, 28, 54, 80, 106, 132, 158],
  [6, 32, 58, 84, 110, 136, 162],
  [6, 26, 54, 82, 110, 138, 166],
  [6, 30, 58, 86, 114, 142, 170]
];

function numRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) {
      result -= 36;
    }
  }
  return result;
}

function numDataCodewords(version: number): number {
  return (
    Math.floor(numRawDataModules(version) / 8) -
    ECC_CODEWORDS_PER_BLOCK_M[version] * NUM_BLOCKS_M[version]
  );
}

/** Byte-mode capacity at level M for a version (exported for tests). */
export function qrByteCapacity(version: number): number {
  const dataBits = numDataCodewords(version) * 8;
  const headerBits = 4 + (version <= 9 ? 8 : 16);
  return Math.floor((dataBits - headerBits) / 8);
}

// --- Galois field GF(256), primitive polynomial x^8+x^4+x^3+x^2+1 (0x11D) ---
function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    if (((y >>> i) & 1) !== 0) {
      z ^= x;
    }
  }
  return z & 0xff;
}

function reedSolomonDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < result.length) {
        result[j] ^= result[j + 1];
      }
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data: number[], divisor: number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    divisor.forEach((coef, i) => {
      result[i] ^= gfMultiply(coef, factor);
    });
  }
  return result;
}

class BitBuffer {
  bits: number[] = [];
  append(value: number, length: number) {
    for (let i = length - 1; i >= 0; i--) {
      this.bits.push((value >>> i) & 1);
    }
  }
}

function dataCodewords(bytes: Uint8Array, version: number): number[] {
  const capacityBits = numDataCodewords(version) * 8;
  const buffer = new BitBuffer();
  buffer.append(0b0100, 4); // byte mode
  buffer.append(bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) {
    buffer.append(byte, 8);
  }
  buffer.append(0, Math.min(4, capacityBits - buffer.bits.length));
  buffer.append(0, (8 - (buffer.bits.length % 8)) % 8);
  for (let pad = 0xec; buffer.bits.length < capacityBits; pad ^= 0xec ^ 0x11) {
    buffer.append(pad, 8);
  }
  const result: number[] = [];
  for (let i = 0; i < buffer.bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | buffer.bits[i + j];
    }
    result.push(byte);
  }
  return result;
}

function addEccAndInterleave(data: number[], version: number): number[] {
  const numBlocks = NUM_BLOCKS_M[version];
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK_M[version];
  const rawCodewords = Math.floor(numRawDataModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = reedSolomonDivisor(blockEccLen);
  const blocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const dataLen = shortBlockLen - blockEccLen + (i >= numShortBlocks ? 1 : 0);
    const block = data.slice(offset, offset + dataLen);
    offset += dataLen;
    blocks.push([...block, ...reedSolomonRemainder(block, divisor)]);
  }
  const result: number[] = [];
  const maxLen = Math.max(...blocks.map((block) => block.length));
  for (let i = 0; i < maxLen; i++) {
    blocks.forEach((block, index) => {
      // Skip the padding position in short blocks (data/ECC boundary).
      if (i !== shortBlockLen - blockEccLen || index >= numShortBlocks) {
        if (i < block.length) {
          result.push(block[i]);
        }
      }
    });
  }
  return result;
}

export interface QrMatrix {
  version: number;
  size: number;
  /** modules[y][x], true = dark. No quiet zone. */
  modules: boolean[][];
}

function buildMatrix(version: number, data: number[], mask: number): boolean[][] {
  const size = version * 4 + 17;
  const modules: (boolean | null)[][] = Array.from({ length: size }, () =>
    new Array<boolean | null>(size).fill(null)
  );
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && x < size && y >= 0 && y < size) {
      modules[y][x] = dark;
    }
  };

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  // Finder patterns with separators.
  const drawFinder = (left: number, top: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const inFinder = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const dark =
          inFinder &&
          (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        set(left + dx, top + dy, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(size - 7, 0);
  drawFinder(0, size - 7);

  // Alignment patterns (skip the three finder corners).
  const centers = ALIGNMENT_CENTERS[version];
  for (const cy of centers) {
    for (const cx of centers) {
      const nearFinder =
        (cx === centers[0] && cy === centers[0]) ||
        (cx === centers[centers.length - 1] && cy === centers[0]) ||
        (cx === centers[0] && cy === centers[centers.length - 1]);
      if (nearFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Reserve format information (drawn after masking) and version info.
  const drawFormatBits = (maskValue: number) => {
    // Level M format bits are 00; data = (00 << 3) | mask.
    const dataBits = maskValue;
    let rem = dataBits;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    const bits = ((dataBits << 10) | rem) ^ 0x5412;
    const getBit = (i: number) => ((bits >>> i) & 1) !== 0;
    // First copy, around the top-left finder.
    for (let i = 0; i <= 5; i++) set(8, i, getBit(i));
    set(8, 7, getBit(6));
    set(8, 8, getBit(7));
    set(7, 8, getBit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, getBit(i));
    // Second copy, split along the other finders.
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, getBit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, getBit(i));
    set(8, size - 8, true); // dark module
  };
  drawFormatBits(0); // reserve cells; real mask drawn below

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      set(size - 11 + (i % 3), Math.floor(i / 3), dark);
      set(Math.floor(i / 3), size - 11 + (i % 3), dark);
    }
  }

  // Data placement: two-column zigzag from bottom-right, skipping column 6.
  const totalBits = data.length * 8;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (modules[y][x] === null) {
          let dark = false;
          if (bitIndex < totalBits) {
            dark = ((data[Math.floor(bitIndex / 8)] >>> (7 - (bitIndex % 8))) & 1) !== 0;
            bitIndex++;
          }
          if (maskApplies(mask, x, y)) {
            dark = !dark;
          }
          modules[y][x] = dark;
        }
      }
    }
  }

  drawFormatBits(mask);
  return modules.map((row) => row.map((cell) => cell === true));
}

function maskApplies(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

/** Standard four-rule mask penalty (lower is better). */
function penaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;
  const lines: boolean[][] = [...modules];
  for (let x = 0; x < size; x++) {
    lines.push(modules.map((row) => row[x]));
  }
  // Rule 1: runs of >=5 same-colour modules.
  // Rule 3: finder-like 1:1:3:1:1 pattern with a 4-module light run.
  for (const line of lines) {
    let runColor = line[0];
    let runLength = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === runColor) {
        runLength++;
      } else {
        if (runLength >= 5) score += runLength - 2;
        runColor = line[i];
        runLength = 1;
      }
    }
    for (let i = 0; i + 11 <= size; i++) {
      const window = line.slice(i, i + 11);
      const patternA = [true, false, true, true, true, false, true, false, false, false, false];
      const patternB = [false, false, false, false, true, false, true, true, true, false, true];
      if (
        window.every((cell, j) => cell === patternA[j]) ||
        window.every((cell, j) => cell === patternB[j])
      ) {
        score += 40;
      }
    }
  }
  // Rule 2: 2x2 same-colour blocks.
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const color = modules[y][x];
      if (modules[y][x + 1] === color && modules[y + 1][x] === color && modules[y + 1][x + 1] === color) {
        score += 3;
      }
    }
  }
  // Rule 4: dark-module proportion deviation from 50%.
  const darkCount = modules.flat().filter(Boolean).length;
  const percent = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/**
 * Encode text as a QR matrix at level M, smallest fitting version.
 * Throws when the payload exceeds version 40-M byte capacity (2,331 bytes).
 */
export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (version <= 40 && bytes.length > qrByteCapacity(version)) {
    version++;
  }
  if (version > 40) {
    throw new Error("QR payload is too large to encode.");
  }
  const interleaved = addEccAndInterleave(dataCodewords(bytes, version), version);
  let best: boolean[][] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = buildMatrix(version, interleaved, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return { version, size: version * 4 + 17, modules: best! };
}

/**
 * Render a QR matrix as a standalone SVG string with a quiet zone.
 * Dark modules are one path; background is white so wallet apps and
 * thermal/browser printing always see maximum contrast.
 */
export function qrSvg(text: string, options: { margin?: number; title?: string } = {}): string {
  const margin = options.margin ?? 4;
  const { size, modules } = encodeQr(text);
  const total = size + margin * 2;
  let path = "";
  modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) {
        path += `M${x + margin} ${y + margin}h1v1h-1z`;
      }
    });
  });
  const title = options.title
    ? `<title>${options.title.replace(/[<>&"]/g, "")}</title>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="QR code">${title}<rect width="${total}" height="${total}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`;
}
