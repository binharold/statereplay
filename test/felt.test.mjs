import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FELT_PRIME, encodeShortString, parseFeltLiteral, toDecimal, toHex} from '../src/starknet/felt.mjs';

test('felts convert between hex, decimal and bigint', () => {
  assert.equal(toDecimal('0x1e'), '30');
  assert.equal(toDecimal(30n), '30');
  assert.equal(toHex('30'), '0x1e');
  assert.equal(toHex('0x0001e'), '0x1e', 'leading zeros are dropped');
});

test('short strings encode as big-endian ASCII', () => {
  assert.equal(encodeShortString('ALLOWANCE'), 0x414c4c4f57414e4345n);
  assert.equal(encodeShortString(''), 0n);
});

test('parseFeltLiteral accepts decimal, hex and quoted short strings', () => {
  assert.equal(parseFeltLiteral('30'), '30');
  assert.equal(parseFeltLiteral('0x1E'), '30');
  assert.equal(parseFeltLiteral("'ADMIN'"), encodeShortString('ADMIN').toString());
  assert.equal(parseFeltLiteral("''"), '0');
  assert.equal(parseFeltLiteral(`'${'x'.repeat(31)}'`), encodeShortString('x'.repeat(31)).toString());
  assert.equal(parseFeltLiteral((FELT_PRIME - 1n).toString()), (FELT_PRIME - 1n).toString());
});

test('parseFeltLiteral rejects everything else', () => {
  for (const text of ['', '-1', '1.5', '007', '0x', '0xg', ' 1', 'ADMIN', `'${'x'.repeat(32)}'`, "'é'", "'unterminated"]) {
    assert.equal(parseFeltLiteral(text), null, text);
  }
  assert.equal(parseFeltLiteral(FELT_PRIME.toString()), null, 'the prime itself is out of range');
  assert.equal(parseFeltLiteral(30), null, 'numbers are not accepted: JSON numbers lose precision');
});
