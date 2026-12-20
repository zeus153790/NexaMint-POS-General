import { describe, expect, it } from "vitest";
import { encodeQr, qrByteCapacity, qrSvg } from "./qrCode";
import { emvCrc16, walletQrPayload } from "./emvQr";


// Independent read-back: pull format bits + data codewords out of the
// matrix the way a scanner would (unmask, zigzag), without reusing the
// encoder's internals.
function readFormatBits(modules: boolean[][]): number {
  const size = modules.length;
  let bits = 0;
  const set = (i: number, dark: boolean) => { if (dark) bits |= 1 << i; };
  for (let i = 0; i <= 5; i++) set(i, modules[i][8]);
  set(6, modules[7][8]);
  set(7, modules[8][8]);
  set(8, modules[8][7]);
  for (let i = 9; i < 15; i++) set(i, modules[8][14 - i]);
  void size;
  return bits;
}
function maskApplies(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}
function isFunctionModule(version: number, x: number, y: number): boolean {
  const size = version * 4 + 17;
  if (x === 6 || y === 6) return true;
  if (x <= 8 && y <= 8) return true;
  if (x >= size - 8 && y <= 8) return true;
  if (x <= 8 && y >= size - 8) return true;
  if (version >= 7 && ((x >= size - 11 && x <= size - 9 && y <= 5) || (y >= size - 11 && y <= size - 9 && x <= 5))) return true;
  const centers: Record<number, number[]> = { 5: [6, 30], 9: [6, 26, 46] };
  const list = centers[version] ?? [];
  for (const cy of list) {
    for (const cx of list) {
      const corner =
        (cx === list[0] && cy === list[0]) ||
        (cx === list[list.length - 1] && cy === list[0]) ||
        (cx === list[0] && cy === list[list.length - 1]);
      if (!corner && Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2) return true;
    }
  }
  return false;
}
function readCodewords(version: number, modules: boolean[][]): number[] {
  const size = modules.length;
  const format = readFormatBits(modules) ^ 0x5412;
  const mask = (format >>> 10) & 0b111;
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunctionModule(version, x, y)) {
          bits.push(modules[y][x] !== maskApplies(mask, x, y) ? 1 : 0);
        }
      }
    }
  }
  const codewords: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  }
  return codewords;
}

describe("qr encoder", () => {
  it("matches published byte capacities at level M", () => {
    // ISO 18004 byte-mode capacities, level M.
    expect(qrByteCapacity(1)).toBe(14);
    expect(qrByteCapacity(2)).toBe(26);
    expect(qrByteCapacity(3)).toBe(42);
    expect(qrByteCapacity(4)).toBe(62);
    expect(qrByteCapacity(5)).toBe(84);
    expect(qrByteCapacity(6)).toBe(106);
    expect(qrByteCapacity(7)).toBe(122);
    expect(qrByteCapacity(8)).toBe(152);
    expect(qrByteCapacity(9)).toBe(180);
    expect(qrByteCapacity(10)).toBe(213);
    expect(qrByteCapacity(20)).toBe(666);
    expect(qrByteCapacity(40)).toBe(2331);
  });

  it("picks the smallest fitting version and draws finder/timing/dark modules", () => {
    const small = encodeQr("POS-123456");
    expect(small.version).toBe(1);
    expect(small.size).toBe(21);
    // Finder pattern corners and centre.
    expect(small.modules[0][0]).toBe(true);
    expect(small.modules[0][6]).toBe(true);
    expect(small.modules[3][3]).toBe(true);
    expect(small.modules[1][1]).toBe(false);
    expect(small.modules[0][20]).toBe(true);
    expect(small.modules[20][0]).toBe(true);
    // Timing pattern alternates.
    expect(small.modules[6][8]).toBe(true);
    expect(small.modules[6][9]).toBe(false);
    // Dark module.
    expect(small.modules[small.size - 8][8]).toBe(true);

    const wallet = encodeQr("x".repeat(180));
    expect(wallet.version).toBe(9);
    expect(encodeQr("x".repeat(181)).version).toBe(10);
  });

  it("is deterministic and renders an SVG with a quiet zone", () => {
    const first = qrSvg("HELLO");
    expect(first).toBe(qrSvg("HELLO"));
    expect(first).toContain("<svg");
    expect(first).toContain('viewBox="0 0 29 29"'); // 21 + 4*2 margin
    expect(first).not.toBe(qrSvg("HELLO!"));
  });


  it("read-back: format bits are level M with valid BCH, data decodes to the input", () => {
    const text = "POS-123456";
    const { version, modules } = encodeQr(text);
    const format = readFormatBits(modules) ^ 0x5412;
    expect(format >>> 13).toBe(0); // level M format bits are 00
    // BCH: the 15-bit value must be divisible by generator 0x537.
    let rem = format;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    }
    expect(rem).toBe(0);
    const codewords = readCodewords(version, modules);
    // Byte mode header: 0100 + 8-bit length, then the text bytes.
    const bitString = codewords.map((byte) => byte.toString(2).padStart(8, "0")).join("");
    expect(bitString.slice(0, 4)).toBe("0100");
    expect(parseInt(bitString.slice(4, 12), 2)).toBe(text.length);
    const decoded = Array.from({ length: text.length }, (_, i) =>
      String.fromCharCode(parseInt(bitString.slice(12 + i * 8, 20 + i * 8), 2))
    ).join("");
    expect(decoded).toBe(text);
  });

  it("read-back: multi-block version interleaves the right number of codewords", () => {
    const { version, modules } = encodeQr("x".repeat(84)); // version 5-M
    expect(version).toBe(5);
    // 134 total codewords at version 5.
    expect(readCodewords(version, modules)).toHaveLength(134);
  });

  it("throws beyond version 40-M capacity instead of truncating money payloads", () => {
    expect(() => encodeQr("x".repeat(2332))).toThrow();
  });
});

describe("emv wallet payload", () => {
  // EMV sample structure: format, static initiation, merchant account,
  // MCC, currency MMK (104), country MM, name, CRC.
  const body =
    "000201" + "010211" + "26170012MMQRTESTACC01" + "52045411" + "5303104" + "5802MM" + "5909TEST SHOP";
  const stored = `${body}6304${emvCrc16(`${body}6304`)}`;

  it("embeds the amount, switches to dynamic, and recomputes a valid CRC", () => {
    const result = walletQrPayload(stored, 15000);
    expect(result.amountEmbedded).toBe(true);
    expect(result.payload).toContain("010212");
    expect(result.payload).toContain("540515000");
    expect(result.payload.slice(-8, -4)).toBe("6304");
    expect(emvCrc16(result.payload.slice(0, -4))).toBe(result.payload.slice(-4));
    // Original merchant fields survive untouched.
    expect(result.payload).toContain("26170012MMQRTESTACC01");
    expect(result.payload).toContain("5909TEST SHOP");
  });

  it("replaces an existing amount and leaves an already-correct payload alone", () => {
    const withAmount = walletQrPayload(stored, 5000).payload;
    expect(walletQrPayload(withAmount, 5000)).toEqual({ payload: withAmount, amountEmbedded: true });
    const changed = walletQrPayload(withAmount, 7500);
    expect(changed.payload).toContain("54047500");
    expect(changed.payload).not.toContain("54045000");
    expect(emvCrc16(changed.payload.slice(0, -4))).toBe(changed.payload.slice(-4));
  });

  it("passes non-EMV payloads through unchanged for manual amount entry", () => {
    expect(walletQrPayload("09123456789", 15000)).toEqual({
      payload: "09123456789",
      amountEmbedded: false
    });
    expect(walletQrPayload("https://pay.example/abc", 15000).amountEmbedded).toBe(false);
  });

  it("refuses to rewrite a payload whose stored CRC does not verify", () => {
    const corrupt = `${stored.slice(0, -1)}${stored.endsWith("0") ? "1" : "0"}`;
    expect(walletQrPayload(corrupt, 15000)).toEqual({ payload: corrupt, amountEmbedded: false });
  });
});
