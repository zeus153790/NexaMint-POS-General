// Weak-PIN policy, mirrored server-side by app.is_weak_pin() in
// 20261221000000_scale_safety_nets.sql. Keep the two in sync: the client
// check is for instant feedback, the server check is the enforcement.
//
// A PIN is weak when it is:
//  - all the same digit (0000, 1111, 777777)
//  - a straight ascending/descending run (1234, 4321, 012345, 9876)
//  - an alternating pair (1212, 212121, 1010)
//  - a repeated block (123123, 112233 is not caught; 121212 is alternating)
//  - on the small common-PIN blocklist below (keypad shapes etc.)
// Non-digit PINs of length >= 4 are allowed (staff PINs may be
// alphanumeric); only digit PINs get the pattern checks.

const COMMON_WEAK_PINS = new Set([
  "2580", // keypad middle column
  "0852",
  "08520",
  "25800",
  "1004",
  "2000",
  "2001",
  "2020",
  "2024",
  "2025",
  "2026",
  "6969",
  "1122",
  "2211",
  "123123",
  "112233",
  "123321",
  "654321",
  "123456",
  "1234567",
  "12345678",
  "87654321",
  "111111",
  "000000"
]);

export function isWeakPin(pin: string): boolean {
  const value = pin.trim();
  if (!/^\d+$/.test(value)) return false;
  if (COMMON_WEAK_PINS.has(value)) return true;
  const digits = [...value].map(Number);
  if (digits.every((digit) => digit === digits[0])) return true;
  const ascending = digits.every((digit, i) => i === 0 || digit === digits[i - 1] + 1);
  const descending = digits.every((digit, i) => i === 0 || digit === digits[i - 1] - 1);
  if (ascending || descending) return true;
  // Alternating ABAB… (1212, 101010)
  if (digits.length >= 4 && digits.every((digit, i) => digit === digits[i % 2])) return true;
  // Repeated block: first half === second half (123123, 456456)
  if (digits.length >= 6 && digits.length % 2 === 0) {
    const half = digits.length / 2;
    if (value.slice(0, half) === value.slice(half)) return true;
  }
  return false;
}

/** Returns an i18n key for the problem, or null when the PIN is acceptable. */
export function pinPolicyErrorKey(pin: string): "pin.tooShort" | "pin.weak" | null {
  const value = pin.trim();
  if (value.length < 4) return "pin.tooShort";
  if (isWeakPin(value)) return "pin.weak";
  return null;
}
