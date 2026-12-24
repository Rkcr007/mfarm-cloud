import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCardNumber, luhn, maskCardNumbers } from '../src/ai/pii.ts';

/**
 * Card numbers an app shows are masked before any model call (ADR-0061 §8). The numbers below are the
 * networks' published TEST numbers, never a real card's.
 */

test('a card number of every network is found, and only its last four are left', () => {
  for (const [n, last] of [
    ['4242424242424242', '4242'], ['4111111111111111', '1111'], ['5555555555554444', '4444'], ['2223003122003222', '3222'],
    ['378282246310005', '0005'], ['6011111111111117', '1117'], ['3530111333300000', '0000'], ['36227206271667', '1667'],
    ['6200000000000005', '0005'], ['6521000000000007', '0007'],
  ]) {
    assert.equal(isCardNumber(n), true, n);
    assert.equal(maskCardNumbers(`Pay with ${n}.`), `Pay with •••• ${last}.`, n);
  }
});

test('grouped the way apps show them', () => {
  assert.equal(maskCardNumbers('Card 4242 4242 4242 4242 saved'), 'Card •••• 4242 saved');
  assert.equal(maskCardNumbers('4242-4242-4242-4242'), '•••• 4242');
  assert.equal(maskCardNumbers('Amex 3782 822463 10005'), 'Amex •••• 0005');
  assert.equal(maskCardNumbers('two: 4242424242424242 and 5555 5555 5555 4444'), 'two: •••• 4242 and •••• 4444');
});

test('what only looks like one is left alone, so a task can still check it', () => {
  assert.equal(luhn('4242424242424241'), false);
  assert.equal(maskCardNumbers('4242424242424241'), '4242424242424241', 'a wrong check digit');
  assert.equal(maskCardNumbers('Order 9000000000000008'), 'Order 9000000000000008', 'no network starts with 9');
  assert.equal(maskCardNumbers('Ref 1234567890123452'), 'Ref 1234567890123452', 'Luhn-valid, but no network has prefix 1');
  assert.equal(maskCardNumbers('42424242424242420'), '42424242424242420', 'Visa has no 17-digit numbers');
  assert.equal(maskCardNumbers('Call 98765 43210'), 'Call 98765 43210', 'a phone number is too short');
  assert.equal(maskCardNumbers('id 104242424242424242'), 'id 104242424242424242', 'part of a longer number');
  assert.equal(maskCardNumbers('Card ending 4242'), 'Card ending 4242', 'already masked by the app');
  assert.equal(maskCardNumbers(''), '');
});
