import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { bootstrapReference, example } from './helpers.ts';
import { store } from '../src/store.ts';
import {
  budgetView,
  ingestDespatch,
  ingestOrder,
  ingestOrderResponse,
  lineCommitment,
} from '../src/orders.ts';

const BRI = '0088:7300010000001';
const GHE = '0088:7300010000002';

beforeEach(() => bootstrapReference());

test('更改单暂时查不清：待确认期间沿用老价与可证明事实，下一次确认后继续', () => {
  ingestOrder(example('order.xml'), '2026-11-22T08:00:00Z');
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  // 更改单已发但供方暂未受理
  ingestOrder(example('change.xml'), '2026-11-23T16:00:00Z');
  let st = store.orders.get('PO-904')!;
  assert.equal(st.changePending?.docId, 'PO-904-R1');
  let commitment = lineCommitment(st, '01');
  // 待确认期间全部按老价，在途 24 件不受影响，未执行 23 件也仍是老价
  assert.ok(commitment.slices.every(s => s.price === '33.75'));
  assert.equal(commitment.slices.reduce((n, s) => n + s.qty, 0), 47);
  // 下一次确认后，未执行份额转新价，在途仍保留老价
  const r1 = example('order-response.xml')
    .replaceAll('SUP-R0', 'SUP-R1')
    .replace('>CA<', '>AB<')
    .replace('>47<', '>29<')
    .replaceAll('33.75', '36.125');
  ingestOrderResponse(r1, '2026-11-24T10:00:00Z');
  st = store.orders.get('PO-904')!;
  assert.equal(st.changePending, undefined);
  commitment = lineCommitment(st, '01');
  assert.equal(commitment.slices.find(s => s.price === '33.75')!.qty, 24);
  assert.equal(commitment.slices.find(s => s.price === '36.125')!.qty, 5);
});

test('两厂额度独立：BRI 占用不影响 GHE 可证明可用额度', () => {
  ingestOrder(example('order.xml'), '2026-11-22T08:00:00Z');
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  const bri = budgetView(BRI);
  const ghe = budgetView(GHE);
  assert.equal(bri.usedMinor > 0, true);
  assert.equal(ghe.usedMinor, 0);
  assert.equal(ghe.availableMinor, ghe.budgetMinor);
  assert.equal(bri.availableMinor, bri.budgetMinor - bri.usedMinor);
});

test('超过工厂批准额度的承诺被拒绝', () => {
  // 构造一张数量巨大的订单，使其含税承诺超过 BRI 额度
  const huge = example('order.xml').replace('>52<', '>9999<');
  ingestOrder(huge, '2026-11-22T08:00:00Z');
  const overResponse = example('order-response.xml').replace('>47<', '>9999<');
  assert.throws(() => ingestOrderResponse(overResponse, '2026-11-22T09:00:00Z'), /额度不足/);
});
