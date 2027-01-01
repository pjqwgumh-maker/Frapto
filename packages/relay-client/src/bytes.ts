// SPDX-License-Identifier: Apache-2.0
//
// Byte helpers on plain Uint8Array / TextEncoder, so the streaming client runs in a WebView as well as in Node
// (no Buffer). They behave like the Buffer calls they replace: a lone surrogate encodes as U+FFFD (3 bytes).

const encoder = new TextEncoder();

/** The number of bytes `s` takes in UTF-8. */
export function byteLength(s: string): number {
  return encoder.encode(s).byteLength;
}

/** Whether `s` takes more than `max` bytes in UTF-8, without encoding it when the length alone decides. */
export function exceedsBytes(s: string, max: number): boolean {
  // A UTF-16 code unit takes between 1 and 3 bytes (a surrogate pair is 2 units and 4 bytes).
  if (s.length > max) return true;
  if (s.length * 3 <= max) return false;
  return byteLength(s) > max;
}

/** A new array holding `parts` one after the other. */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
