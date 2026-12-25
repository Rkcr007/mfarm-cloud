import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * TOTP (RFC 6238) over HOTP (RFC 4226), SHA-1, 6 digits, 30-second steps: the parameters every
 * authenticator app defaults to, and the only ones some of them read from an otpauth URI.
 *
 * Written here rather than taken as a dependency: it is an HMAC and a modulus, and node:crypto has
 * the HMAC. A library would be a supply-chain risk on the one code path that guards sign-in.
 */

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_S = 30;
/** One step either side: a phone clock 30 s off still signs in. RFC 6238 §5.2 recommends at most one. */
export const TOTP_WINDOW = 1;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new shared secret: 20 random bytes (160 bits, RFC 4226 §4's recommendation), base32. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** HOTP(K, C), RFC 4226 §5.3, as a zero-padded decimal string. */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const off = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export function totpStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_S);
}

export function totp(secretB32: string, nowMs = Date.now()): string {
  return hotp(base32Decode(secretB32), totpStep(nowMs));
}

/**
 * The step a code matches, within the window, or null.
 *
 * Returns the STEP, not a boolean, so the caller can refuse a step it has already accepted: a code
 * read over a shoulder must not sign in a second time within its 30 seconds (RFC 6238 §5.2).
 * `afterStep` is the last step this person used; nothing at or before it is accepted.
 */
export function verifyTotp(secretB32: string, code: string, opts: { nowMs?: number; afterStep?: number | null } = {}): number | null {
  const digits = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(digits)) return null;
  const key = base32Decode(secretB32);
  const now = totpStep(opts.nowMs);
  let hit: number | null = null;
  for (let s = now - TOTP_WINDOW; s <= now + TOTP_WINDOW; s++) {
    if (opts.afterStep !== undefined && opts.afterStep !== null && s <= opts.afterStep) continue;
    // Every candidate compared, in constant time, so the timing says nothing about which one matched.
    if (timingSafeEqual(Buffer.from(hotp(key, s)), Buffer.from(digits)) && hit === null) hit = s;
  }
  return hit;
}

/** The URI an authenticator app reads (Key Uri Format): what the QR code encodes. */
export function otpauthUri(secretB32: string, account: string, issuer = 'MFARM'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const q = new URLSearchParams({
    secret: secretB32, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_S),
  });
  return `otpauth://totp/${label}?${q.toString()}`;
}

/** Ten one-time recovery codes, `xxxxx-xxxxx` from an alphabet with no 0/O or 1/l to misread. */
export function newRecoveryCodes(n = 10): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: n }, () => {
    // randomInt, not a byte modulo the alphabet: 256 is not a multiple of 31, and a modulo would make
    // the first letters likelier than the rest.
    const chars = Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join('');
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

/** A recovery code as typed: case, spaces and the dash do not matter. */
export function normaliseRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, '');
}
