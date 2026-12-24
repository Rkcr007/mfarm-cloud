/**
 * CARD NUMBERS THE APP SHOWS, MASKED BEFORE ANY MODEL CALL (ADR-0061 §8, Arc P0-6 #295).
 *
 * Named secrets never reach a model (ADR-0045), but an app under test may show a card number on its
 * own: a saved card, a checkout summary, a receipt. That text would go to the provider in the element
 * list and in the screenshot. A card number is masked to its last four digits (`•••• 4242`, as a
 * receipt prints it), which is still enough for a task to check "the card ending 4242".
 *
 * Only a number that IS a card number: a known card network's prefix, that network's length, and a
 * valid Luhn check digit. An order number or an id of the same length is left alone, so a task that
 * checks one still can. One-time codes and personal data are not here: what to mask there without
 * blinding the model waits on the pilot app (#281).
 */

/** Card networks by prefix and length. Prefixes are the issuer identification ranges networks publish. */
const NETWORKS: Array<{ prefix: RegExp; lengths: number[] }> = [
  { prefix: /^4/, lengths: [13, 16, 19] }, // Visa
  { prefix: /^(5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/, lengths: [16] }, // Mastercard
  { prefix: /^3[47]/, lengths: [15] }, // American Express
  { prefix: /^(6011|65|64[4-9])/, lengths: [16, 19] }, // Discover
  { prefix: /^(60|65|81|82|508)/, lengths: [16] }, // RuPay
  { prefix: /^35(2[89]|[3-8]\d)/, lengths: [16, 19] }, // JCB
  { prefix: /^(30[0-5]|36|38|39)/, lengths: [14, 16, 19] }, // Diners Club
  { prefix: /^62/, lengths: [16, 17, 18, 19] }, // UnionPay
  { prefix: /^(5018|5020|5038|5893|6304|6759|676[1-3])/, lengths: [12, 13, 14, 15, 16, 17, 18, 19] }, // Maestro
];

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export function isCardNumber(digits: string): boolean {
  if (!/^\d{12,19}$/.test(digits) || !luhn(digits)) return false;
  return NETWORKS.some((n) => n.prefix.test(digits) && n.lengths.includes(digits.length));
}

/**
 * A run of digits, optionally grouped by single spaces or dashes (`4242 4242 4242 4242`,
 * `4242-4242-4242-4242`), not part of a longer number on either side.
 */
const CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){11,18}(?![\d])/g;

export const CARD_MASK = '••••';

/** The text with every card number in it masked to its last four digits. */
export function maskCardNumbers(text: string): string {
  if (!/\d{4}/.test(text)) return text;
  return text.replace(CANDIDATE, (m) => {
    const digits = m.replace(/[ -]/g, '');
    return isCardNumber(digits) ? `${CARD_MASK} ${digits.slice(-4)}` : m;
  });
}
