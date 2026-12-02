import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocateByWeight, formatMinor, lineNetMinor, taxMinor, toMinor } from '../src/money.ts';

test('最小货币单位换算与多位小数单价精确乘积', () => {
  assert.equal(toMinor('33.75', 'EUR'), 3375);
  assert.equal(toMinor('735.08', 'EUR'), 73508);
  assert.equal(lineNetMinor('33.75', 18, 'EUR'), 60750);
  assert.equal(lineNetMinor('36.125', 8, 'EUR'), 28900); // 289.00
  assert.equal(lineNetMinor('36.125', 5, 'EUR'), 18063); // 180.625 -> 180.63 半进位
  assert.equal(formatMinor(73508, 'EUR'), '735.08');
  assert.equal(formatMinor(-500, 'EUR'), '-5.00');
});

test('税额半进位', () => {
  assert.equal(taxMinor(27000, 21), 5670);
  assert.equal(taxMinor(60750, 21), 12758); // 12757.5 -> 12758
  assert.equal(taxMinor(-6750, 21), -1418);
});

test('发票级折扣按权重分摊且总和严格守恒（最大余数法）', () => {
  const shares = allocateByWeight(-100, [30, 70]);
  assert.deepEqual(shares, [-30, -70]);
  const uneven = allocateByWeight(100, [1, 1, 1]);
  assert.equal(uneven.reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(uneven, [34, 33, 33]);
  // 零权重时不分摊，交由调用方挂起受影响票款
  assert.deepEqual(allocateByWeight(500, [0, 0]), [0, 0]);
});
