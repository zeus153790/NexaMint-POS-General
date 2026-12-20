/**
 * EMVCo merchant-presented QR payload handling (MMQR and friends).
 *
 * Shop payment accounts store one static payload string. To show the
 * customer a QR that already carries the sale amount, the amount tag (54)
 * is inserted/replaced and the CRC (tag 63) recomputed — but only when
 * the payload parses as strict EMV TLV and its existing CRC verifies.
 * Anything else (KBZPay/Wave proprietary strings, phone numbers, corrupt
 * payloads) is rendered exactly as stored; the cashier screen shows the
 * amount in large type for the customer to enter manually. Never guess
 * at a money payload's format.
 */

interface TlvField {
  tag: string;
  value: string;
}

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), as EMVCo requires. */
export function emvCrc16(text: string): string {
  let crc = 0xffff;
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function parseTlv(payload: string): TlvField[] | null {
  const fields: TlvField[] = [];
  let offset = 0;
  while (offset < payload.length) {
    if (offset + 4 > payload.length) return null;
    const tag = payload.slice(offset, offset + 2);
    const lengthText = payload.slice(offset + 2, offset + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lengthText)) return null;
    const length = Number(lengthText);
    const valueStart = offset + 4;
    if (valueStart + length > payload.length) return null;
    fields.push({ tag, value: payload.slice(valueStart, valueStart + length) });
    offset = valueStart + length;
  }
  return fields.length ? fields : null;
}

function serialize(fields: TlvField[]): string {
  return fields
    .map((field) => `${field.tag}${String(field.value.length).padStart(2, "0")}${field.value}`)
    .join("");
}

export interface WalletQrPayload {
  /** String to encode in the QR image. */
  payload: string;
  /** True when the amount is embedded in the payload itself. */
  amountEmbedded: boolean;
}

/**
 * Return the payload to display for a sale of `amount` whole kyat.
 * EMV payloads get tag 54 set to the amount, point-of-initiation (tag 01)
 * switched to dynamic ("12"), and a fresh CRC. Non-EMV payloads pass
 * through unchanged with amountEmbedded=false.
 */
export function walletQrPayload(storedPayload: string, amount: number): WalletQrPayload {
  const payload = storedPayload.trim();
  const wholeAmount = Math.round(amount);
  if (!payload || !Number.isFinite(amount) || wholeAmount <= 0) {
    return { payload, amountEmbedded: false };
  }
  const fields = parseTlv(payload);
  if (!fields) {
    return { payload, amountEmbedded: false };
  }
  const crcField = fields[fields.length - 1];
  const formatField = fields.find((field) => field.tag === "00");
  if (crcField.tag !== "63" || crcField.value.length !== 4 || formatField?.value !== "01") {
    return { payload, amountEmbedded: false };
  }
  // Only rewrite payloads whose stored CRC verifies; a mismatch means the
  // stored string is not the EMV payload it looks like.
  const bodyWithoutCrcValue = payload.slice(0, -4);
  if (emvCrc16(bodyWithoutCrcValue) !== crcField.value.toUpperCase()) {
    return { payload, amountEmbedded: false };
  }

  const amountText = String(wholeAmount);
  const existingAmount = fields.find((field) => field.tag === "54");
  if (existingAmount && Number(existingAmount.value) === wholeAmount) {
    return { payload, amountEmbedded: true };
  }

  const next = fields
    .filter((field) => field.tag !== "63" && field.tag !== "54")
    .map((field) => (field.tag === "01" ? { ...field, value: "12" } : field));
  if (!next.some((field) => field.tag === "01")) {
    next.splice(1, 0, { tag: "01", value: "12" });
  }
  // Keep tag order ascending where practical: amount goes before the
  // country/name block (tags 55+) and after currency (53).
  const insertAt = next.findIndex((field) => Number(field.tag) > 54);
  const amountField = { tag: "54", value: amountText };
  if (insertAt === -1) {
    next.push(amountField);
  } else {
    next.splice(insertAt, 0, amountField);
  }
  const body = `${serialize(next)}6304`;
  return { payload: `${body}${emvCrc16(body)}`, amountEmbedded: true };
}
