import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { bootstrapReference, example } from './helpers.ts';
import { store } from '../src/store.ts';
import {
  budgetView,
  ingestCancellation,
  ingestDespatch,
  ingestOrder,
  ingestOrderResponse,
  lineCommitment,
  orderCommitments,
} from '../src/orders.ts';
import { loadGateCsv, toPce, transferView, transportEvidence } from '../src/warehouse.ts';

const AT = '2026-11-22T08:00:00Z';
const BRI = '0088:7300010000001';
const GHE = '0088:7300010000002';

beforeEach(() => bootstrapReference());

test('未批准买方/供应商/物料不能自动产生订单', () => {
  const xml = example('order.xml')
    .replaceAll('7300010000001', '7300010009999');
  assert.throws(() => ingestOrder(xml, AT), /无框架授权/);
  const wrongContract = example('order.xml').replaceAll('FW-113', 'FW-999');
  assert.throws(() => ingestOrder(wrongContract, AT), /不是有效框架合同/);
});

test('订单版本与供方受理：未受理更改不产生约束，受理后保留可查关系', () => {
  ingestOrder(example('order.xml'), AT);
  // 供方部分确认 47 件、老价
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  const state = store.orders.get('PO-904')!;
  const v0 = state.lines[0]!.versions[0]!;
  assert.equal(v0.responseCode, 'CA');
  assert.equal(v0.responseQty, 47);
  assert.equal(state.committedMinor > 0, true);
  // BRI 额度被本单占用，GHE 额度不受影响
  assert.equal(budgetView(BRI).usedMinor, state.committedMinor);
  assert.equal(budgetView(GHE).usedMinor, 0);

  // 更改单 R1 尚未取得供方受理
  ingestOrder(example('change.xml'), '2026-11-23T08:00:00Z');
  assert.equal(state.changePending?.docId, 'PO-904-R1');
  // 第二张更改单在待确认期间被拒绝
  assert.throws(
    () => ingestOrder(example('change.xml').replaceAll('PO-904-R1', 'PO-904-R2'), '2026-11-23T08:30:00Z'),
    /未取得供方受理/,
  );
});

test('在途数量按老价保留，新价只适用未执行份额', () => {
  ingestOrder(example('order.xml'), AT);
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  // 供方已按前一版本发货 24 件
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  // 更改到 29 件、新价 36.125，并由供方受理
  ingestOrder(example('change.xml'), '2026-11-23T08:00:00Z');
  const responseR1 = example('order-response.xml')
    .replaceAll('SUP-R0', 'SUP-R1')
    .replace('>CA<', '>AB<')
    .replace('>47<', '>29<')
    .replaceAll('33.75', '36.125');
  ingestOrderResponse(responseR1, '2026-11-23T10:00:00Z');
  const commitment = lineCommitment(store.orders.get('PO-904')!, '01');
  assert.equal(commitment.committedQty, 29);
  assert.equal(commitment.despatchedQty, 24);
  // 24 件在途保留老价 33.75，5 件未执行适用新价 36.125
  const oldSlice = commitment.slices.find(s => s.price === '33.75')!;
  const newSlice = commitment.slices.find(s => s.price === '36.125')!;
  assert.equal(oldSlice.qty, 24);
  assert.equal(newSlice.qty, 5);
});

test('采购台不能自行解除在途数量：取消单被拒', () => {
  ingestOrder(example('order.xml'), AT);
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  assert.throws(() => ingestCancellation(example('cancel.xml'), '2026-11-24T08:00:00Z'), /不能自行解除/);
});

test('运输单数量不得超过供方承诺', () => {
  ingestOrder(example('order.xml'), AT);
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  const over = example('despatch.xml').replace('>24<', '>48<');
  assert.throws(() => ingestDespatch(over, '2026-11-23T09:30:00Z'), /超过供方承诺/);
});

test('仓库独立签收：箱按合同换算，散件与外箱不直接相加', () => {
  assert.equal(toPce('F-5', 3, 'CT'), 24); // unitsPerCarton=8
  assert.equal(toPce('F-5', 16, 'PCE'), 16);
  ingestOrder(example('order.xml'), AT);
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  loadGateCsv(example('gate.csv'), '2026-11-23T15:00:00Z');

  const evidence = transportEvidence('PO-904', '01');
  // 到货 3 箱=24 件；ACCEPT 18 被 CORRECT 订正为 16；移交 8 件给 GHE
  assert.equal(evidence.arrivedPce, 24);
  assert.equal(evidence.netAcceptedPce, 16); // BRI 8 + GHE 8
  assert.equal(evidence.issuedToProductionPce, 7);
  // BRI 自身保留 8 件，另 8 件移交 GHE
  const bri = store.claims.find(c => c.plant === 'BRI' && c.kind === 'accept')!;
  const ghe = store.claims.find(c => c.plant === 'GHE' && c.kind === 'transfer-in')!;
  assert.equal(bri.qtyPce, 8);
  assert.equal(ghe.qtyPce, 8);
  assert.equal(ghe.transferId, 'TR-21');
  // 同一托不会同时计入两家：BRI 凭据已扣除移交量
  const total = store.claims.filter(c => !c.revoked).reduce((n, c) => n + c.qtyPce, 0);
  assert.equal(total, 16);
});

test('跨厂移交两段均签收才完成，单段不产生新索赔', () => {
  ingestOrder(example('order.xml'), AT);
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  // 只喂入 TRANSFER_OUT 一段
  const partial = example('gate.csv')
    .split('\n')
    .filter(line => !line.startsWith('GHE'))
    .join('\n');
  loadGateCsv(partial, '2026-11-23T15:00:00Z');
  const view = transferView();
  assert.equal(view.find(t => t.transferId === 'TR-21')!.status, 'PENDING');
  // GHE 尚未取得任何接收凭据
  assert.equal(store.claims.some(c => c.plant === 'GHE'), false);
});

test('已签收及投产份额保留签收当时有效价格，不回溯套新价', () => {
  ingestOrder(example('order.xml'), AT);
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  // 先在老价版本下完成签收（11-23 11:00），再让更改单被受理
  loadGateCsv(example('gate.csv'), '2026-11-23T15:00:00Z');
  ingestOrder(example('change.xml'), '2026-11-23T16:00:00Z');
  const responseR1 = example('order-response.xml')
    .replaceAll('SUP-R0', 'SUP-R1')
    .replace('>CA<', '>AB<')
    .replace('>47<', '>29<')
    .replaceAll('33.75', '36.125');
  ingestOrderResponse(responseR1, '2026-11-23T17:00:00Z');
  for (const claim of store.claims) {
    assert.equal(claim.priceAtAccept, '33.75');
  }
  const commitments = orderCommitments(store.orders.get('PO-904')!);
  assert.equal(commitments[0]!.receivedQty, 16);
});
