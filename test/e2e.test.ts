import assert from 'node:assert/strict';
import { test } from 'node:test';
import { example, get, post, startHarness, type Harness } from './helpers.ts';
import { store } from '../src/store.ts';

test('端到端：订单→受理→发货→签收→发票→批准→批次→到账→税期，经 HTTP 全链路', async () => {
  const h: Harness = await startHarness();
  try {
    // 1. 订单与供方受理
    assert.equal((await post(`${h.hub}/ingest/ubl`, example('order.xml'))).status, 201);
    assert.equal((await post(`${h.hub}/ingest/ubl`, example('order-response.xml'))).status, 201);
    // 2. 发货与仓库来件
    assert.equal((await post(`${h.hub}/ingest/ubl`, example('despatch.xml'))).status, 201);
    assert.equal((await post(`${h.hub}/ingest/gate`, example('gate.csv'), { 'Content-Type': 'text/csv' })).status, 201);

    // 3. 承诺与收货证据可查
    const order = await get(`${h.hub}/orders/PO-904`);
    assert.equal(order.json.commitments[0].receivedQty, 16);
    const evidence = await get(`${h.hub}/orders/PO-904/lines/01/evidence`);
    assert.equal(evidence.json.netAcceptedPce, 16);
    const transfers = await get(`${h.hub}/receipts/transfers`);
    assert.equal(transfers.json[0].status, 'COMPLETED');

    // 4. 发票接入：BRI 8 件可先结
    const invoice = await post(`${h.hub}/ingest/ubl`, example('invoice.xml'));
    assert.equal(invoice.json.mathOk, true);
    assert.equal(invoice.json.allocations[0].approvedQty, 8);
    const pending = await get(`${h.hub}/invoices/INV-57/pending`);
    assert.ok(pending.json[0].reasons.some((r: { reason: string }) => r.reason === 'TRANSPORT'));

    // 5. 发 InvoiceResponse（UQ），经供方通道
    const ires = await post(`${h.hub}/invoices/INV-57/response`, JSON.stringify({ responseId: 'IRES-57', code: 'UQ', note: '部分挂起' }));
    assert.equal(ires.status, 201);
    assert.equal((await get(`${h.supplierBase}/dispatch/IRES-57`)).json.kind, 'ApplicationResponse');

    // 6. 批准 -> 组批 -> 提交 -> 到账
    assert.equal((await post(`${h.hub}/invoices/INV-57/approve`, '')).status, 201);
    const payables = await get(`${h.hub}/payables`);
    const payableId = payables.json[0].id;
    const batch = await post(`${h.hub}/payments/batches`, JSON.stringify({ batch: 'B-E2E-1', plant: 'BRI', currency: 'EUR', payableIds: [payableId] }));
    assert.equal(batch.status, 201);
    const submit = await post(`${h.hub}/payments/batches/B-E2E-1/submit`, '');
    assert.equal(submit.json.status, 'ACCEPTED');
    const paymentId = submit.json.items[0].paymentId;
    const settle = await post(`${h.hub}/payments/${paymentId}/settle`, JSON.stringify({ status: 'BOOKED', receipt: 'EB-E2E', at: '2026-11-27T12:00:00Z' }));
    assert.equal(settle.json.status, 'BOOKED');

    // 7. 工厂与供应方视图各自可见实效
    const bri = await get(`${h.hub}/views/plants/BRI`);
    assert.ok(bri.json.payments.some((p: { paymentId: string }) => p.paymentId === paymentId));
    const supplier = await get(`${h.hub}/views/supplier/0088:7390000013118`);
    assert.ok(supplier.json.payments.some((p: { status: string }) => p.status === 'BOOKED'));

    // 8. 税期结账：已付含该笔，未结不含重复
    const period = await post(`${h.hub}/periods/2026-11/close`, '');
    assert.ok(period.json.paid.some((p: { paymentId: string }) => p.paymentId === paymentId));
    const stored = await get(`${h.hub}/periods/2026-11`);
    assert.equal(stored.json.paid.length, period.json.paid.length);
    assert.equal(store.events.length > 10, true);
  } finally {
    await h.close();
  }
});

test('未授权报文根元素被拒，且非框架合同订单被拒', async () => {
  const h = await startHarness();
  try {
    const bad = await post(`${h.hub}/ingest/ubl`, '<?xml version="1.0"?><Unknown xmlns="x"></Unknown>');
    assert.equal(bad.status, 422);
    const wrong = await post(`${h.hub}/ingest/ubl`, example('order.xml').replaceAll('FW-113', 'FW-000'));
    assert.equal(wrong.status, 400);
  } finally {
    await h.close();
  }
});
