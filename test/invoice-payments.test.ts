import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { bootstrapReference, example, get, post, startHarness, type Harness } from './helpers.ts';
import { store } from '../src/store.ts';
import { ingestOrder, ingestOrderResponse, ingestDespatch } from '../src/orders.ts';
import { loadGateCsv } from '../src/warehouse.ts';
import { allocateInvoice, approveInvoice, explainPending, ingestInvoice, reverseApproval } from '../src/invoice.ts';
import { buildBatch, submitBatch, syncPayment, stopAnalysis, withdrawBatch, lockFx, buildFxBatch, correctionPayment, fxReconciliation, debitForQuote } from '../src/payments.ts';
import { sendInvoiceResponse } from '../src/invoice-response.ts';

const BRI = '0088:7300010000001';

/** 完整跑通：订单 -> 受理 -> 发货 -> 仓库签收/移交 */
function fullFlow(): void {
  ingestOrder(example('order.xml'), '2026-11-22T08:00:00Z');
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  ingestDespatch(example('despatch.xml'), '2026-11-23T09:30:00Z');
  loadGateCsv(example('gate.csv'), '2026-11-23T15:00:00Z');
}

beforeEach(() => bootstrapReference());

test('票面数学正确但货未收：发票只能挂起，不能据此认定应付款', () => {
  // 不装载任何收货，发票数学自洽
  ingestOrder(example('order.xml'), '2026-11-22T08:00:00Z');
  ingestOrderResponse(example('order-response.xml'), '2026-11-22T09:00:00Z');
  const doc = ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
  assert.equal(doc.mathOk, true);
  assert.equal(doc.allocations[0]!.approvedQty, 0);
  assert.equal(doc.allocations[0]!.pendingReasons[0]!.reason, 'TRANSPORT');
  assert.equal(doc.status, 'UNDER_QUERY');
  assert.throws(() => approveInvoice('INV-57', '2026-11-24T09:00:00Z'), /没有需要出账|不存在|不能/);
});

test('票面数学错误直接拒绝，不进入分配', () => {
  fullFlow();
  const bad = example('invoice.xml').replace('<cbc:TaxAmount currencyID="EUR">127.58</cbc:TaxAmount>', '<cbc:TaxAmount currencyID="EUR">999.99</cbc:TaxAmount>');
  const doc = ingestInvoice(bad, '2026-11-24T08:00:00Z');
  assert.equal(doc.mathOk, false);
  assert.equal(doc.status, 'REJECTED');
  assert.match(doc.mathErrors.join(' '), /TaxAmount/);
});

test('发票按接收凭据分配：BRI 8 件可先结，GHE 8 件不计入 BRI 批次，其余挂起', () => {
  fullFlow();
  const doc = ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
  const allocation = doc.allocations[0]!;
  assert.equal(allocation.approvedQty, 8); // 只有 BRI 保留的 8 件
  assert.equal(allocation.pendingQty, 10);
  assert.equal(allocation.claimUsage[0]!.plant, 'BRI');
  // 同一托器材不会同时列到两家：GHE 凭据未被 BRI 票占用
  assert.equal(allocation.claimUsage.some(u => u.plant === 'GHE'), false);
  const reasons = explainPending('INV-57').flatMap(r => r.reasons).map(r => r.reason);
  assert.ok(reasons.includes('TRANSPORT'));
});

test('同一接收凭据不能被多张部分发票重复占用', () => {
  fullFlow();
  ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z'); // 占用 BRI 8 件
  const second = example('invoice.xml')
    .replaceAll('INV-57', 'INV-59')
    .replace('<cbc:InvoicedQuantity unitCode="PCE">18</cbc:InvoicedQuantity>', '<cbc:InvoicedQuantity unitCode="PCE">8</cbc:InvoicedQuantity>')
    .replaceAll('607.50', '270.00')
    .replaceAll('735.08', '326.70')
    .replaceAll('127.58', '56.70');
  const doc2 = ingestInvoice(second, '2026-11-25T08:00:00Z');
  // BRI 凭据余量已为 0，第二张票无可占用凭据
  assert.equal(doc2.allocations[0]!.approvedQty, 0);
});

test('价格口径不符按 PRICE 挂起，等待供应商订正，不按新价放行', () => {
  fullFlow();
  // 更改单被受理后，未执行份额才是新价；但 BRI 已签收份额仍是老价
  ingestOrder(example('change.xml'), '2026-11-23T16:00:00Z');
  const r1 = example('order-response.xml')
    .replaceAll('SUP-R0', 'SUP-R1')
    .replace('>CA<', '>AB<')
    .replace('>47<', '>29<')
    .replaceAll('33.75', '36.125');
  ingestOrderResponse(r1, '2026-11-23T17:00:00Z');
  // 构造一张数学自洽但单价为新价的发票：18 × 36.125 = 650.25，税 136.55，含税 786.80
  const repriced = example('invoice.xml')
    .replaceAll('33.75', '36.125')
    .replaceAll('607.50', '650.25')
    .replaceAll('127.58', '136.55')
    .replaceAll('735.08', '786.80');
  const doc = ingestInvoice(repriced, '2026-11-24T08:00:00Z');
  assert.equal(doc.mathOk, true);
  assert.equal(doc.allocations[0]!.approvedQty, 0);
  assert.ok(doc.allocations[0]!.pendingReasons.some(r => r.reason === 'PRICE'));
});

test('CreditNote 必须引用原票；独立满足部分可先付，预付款分笔抵扣且待款不算已扣', () => {
  fullFlow();
  assert.throws(() => ingestInvoice(example('credit.xml').replaceAll('INV-57', 'INV-NOPE'), '2026-11-24T10:00:00Z'), /原票/);
  const invoice = ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
  const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
  assert.equal(entries.length, 1);
  // 8 件 × 33.75 = 净额 27000 minor；税 21% = 5670；含税 32670
  assert.equal(entries[0]!.grossMinor, 32670);
  // 预付款 ADV-17 有 3500，可分笔抵扣
  assert.equal(entries[0]!.prepaymentUsedMinor, 3500);
  assert.equal(entries[0]!.remainingMinor, entries[0]!.grossMinor - 3500);
  assert.equal(store.availablePrepayment(store.framework!.supplier, 'EUR', 'BRI'), 0);
  void invoice;

  // 红票引用原票，2 件老价：BRI 凭据余量已为 0（8 件全占用），红票无新收货 -> 挂起
  const credit = ingestInvoice(example('credit.xml'), '2026-11-24T10:00:00Z');
  assert.equal(credit.originalInvoiceId, 'INV-57');
  assert.equal(credit.allocations[0]!.approvedQty, 0);
});

test('撤销批准释放预付款与应付项，票据回到待处理且不产生重复占用', () => {
  fullFlow();
  ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
  approveInvoice('INV-57', '2026-11-24T09:00:00Z');
  assert.equal(store.availablePrepayment(store.framework!.supplier, 'EUR', 'BRI'), 0);
  reverseApproval('INV-57', '2026-11-24T11:00:00Z');
  // 预付款占用被释放，应付项被清除，但资金端从未被冒充为已释放
  assert.equal(store.availablePrepayment(store.framework!.supplier, 'EUR', 'BRI'), 3500);
  assert.equal(store.payables.some(p => p.invoiceId === 'INV-57'), false);
  assert.equal(store.invoices.get('INV-57')!.status, 'UNDER_QUERY');
  // 票据仍然有效，其行仍唯一占用 BRI 凭据；再来一张票不能重复使用同一凭据
  const briClaim = store.claims.find(c => c.plant === 'BRI' && c.kind === 'accept')!;
  const totalOccupied = [...store.invoices.values()]
    .flatMap(d => d.allocations)
    .flatMap(a => a.claimUsage)
    .filter(u => u.claimId === briClaim.id)
    .reduce((n, u) => n + u.qtyPce, 0);
  assert.equal(totalOccupied, briClaim.qtyPce);
  assert.equal(store.claimAvailable.get(briClaim.id), 0);
});

test('批次受理、逐笔出账与到账分离；受理前可撤回，受理后只能查逐笔', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
    const batch = buildBatch({ batch: 'B-BRI-1', plant: 'BRI', currency: 'EUR', payableIds: [entries[0]!.id] });
    assert.equal(batch.status, 'BUILT');
    assert.equal(withdrawBatch('B-BRI-1').status, 'WITHDRAWN');
    // 撤回后重新组批
    const batch2 = buildBatch({ batch: 'B-BRI-2', plant: 'BRI', currency: 'EUR', payableIds: [entries[0]!.id] });
    await submitBatch(h.bankBase, 'B-BRI-2');
    assert.equal(batch2.status, 'ACCEPTED');
    const paymentId = batch2.items[0]!.paymentId;
    let payment = await syncPayment(h.bankBase, paymentId);
    assert.equal(payment.status, 'PENDING'); // 受理不等于到账
    assert.throws(() => withdrawBatch('B-BRI-2'), /已受理/);
    // 模拟到账
    const settled = await post(`${h.hub}/payments/${paymentId}/settle`, JSON.stringify({ status: 'BOOKED', receipt: 'EB-31', at: '2026-11-27T12:00:00Z' }));
    assert.equal(settled.status, 200);
    payment = await syncPayment(h.bankBase, paymentId);
    assert.equal(payment.status, 'BOOKED');
    assert.equal(payment.receipt, 'EB-31');
    assert.equal(store.invoices.get('INV-57')!.status, 'PAYMENT_STARTED');
  } finally {
    await h.close();
  }
});

test('同批一笔到账不改变另一笔状态（端到端）', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
    // 手动构造两个等额应付项进入同批（拆款）
    const entry = entries[0]!;
    const half = Math.floor(entry.remainingMinor / 2);
    const rest = entry.remainingMinor - half;
    const batch = {
      batch: 'B-SPLIT',
      plant: 'BRI',
      currency: 'EUR',
      items: [
        { paymentId: 'PAY-S1', supplier: entry.supplier, account: entry.account, minor: half, invoice: 'INV-57' },
        { paymentId: 'PAY-S2', supplier: entry.supplier, account: entry.account, minor: rest, invoice: 'INV-57' },
      ],
    };
    const submitted = await post(`${h.hub}/payments/batches`, JSON.stringify({ batch: batch.batch, plant: 'BRI', currency: 'EUR', payableIds: [] }));
    void submitted;
    // 直接经资金端客户端语义：用内部 buildBatch 不易拆，改为对资金端直接提交两笔
    const bank = await fetch(`${h.bankBase}/v2/batches/B-SPLIT`, { method: 'POST', body: JSON.stringify(batch), headers: { 'Content-Type': 'application/json' } });
    assert.equal(bank.status, 201);
    await fetch(`${h.bankBase}/lab/settlement/PAY-S1`, {
      method: 'POST',
      body: JSON.stringify({ status: 'BOOKED', receipt: 'EB-1', at: '2026-11-27T12:00:00Z' }),
    });
    const s1 = await get(`${h.bankBase}/v2/payments/PAY-S1`);
    const s2 = await get(`${h.bankBase}/v2/payments/PAY-S2`);
    assert.equal(s1.json.status, 'BOOKED');
    assert.equal(s2.json.status, 'PENDING');
  } finally {
    await h.close();
  }
});

test('可停止金额与不可撤回金额：按原承诺区分 PENDING 与 BOOKED', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
    const batch = buildBatch({ batch: 'B-STOP', plant: 'BRI', currency: 'EUR', payableIds: [entries[0]!.id] });
    await submitBatch(h.bankBase, 'B-STOP');
    const paymentId = batch.items[0]!.paymentId;
    // 未到账前：可停止
    let analysis = stopAnalysis(store.claims.find(c => c.plant === 'BRI' && c.kind === 'accept')!.id);
    assert.equal(analysis.stoppable.some(s => s.paymentId === paymentId), true);
    assert.equal(analysis.irreversible.length, 0);
    await post(`${h.hub}/payments/${paymentId}/settle`, JSON.stringify({ status: 'BOOKED', receipt: 'EB-9', at: '2026-11-27T12:00:00Z' }));
    analysis = stopAnalysis(store.claims.find(c => c.plant === 'BRI' && c.kind === 'accept')!.id);
    assert.equal(analysis.irreversible.some(p => p.paymentId === paymentId), true);
  } finally {
    await h.close();
  }
});

test('换汇报价期限/额度/账户校验，锁定后双币独立核对且不能复用', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
    // 报价 FX-G1 属 GHE，不能用于 BRI 付款项（厂别不符）
    await assert.rejects(
      lockFx({ bankBase: h.bankBase, ref: 'H1', quoteId: 'FX-G1', invoiceMinor: entries[0]!.remainingMinor, at: '2026-11-25T10:00:00Z', plant: 'BRI', supplier: entries[0]!.supplier }),
      /属于 GHE/,
    );
    // 期限外
    await assert.rejects(
      lockFx({ bankBase: h.bankBase, ref: 'H2', quoteId: 'FX-G2', invoiceMinor: 1000, at: '2026-12-01T10:00:00Z' }),
      /期限/,
    );
    // 期限内 GHE 报价，正确换算：10000 EUR minor * 853/1000 = 8530 GBP minor
    const quote = store.fxQuotes.find(q => q.id === 'FX-G1')!;
    assert.equal(debitForQuote(quote, 40000), 34120);
    const hold = await lockFx({ bankBase: h.bankBase, ref: 'H3', quoteId: 'FX-G1', invoiceMinor: 40000, at: '2026-11-25T10:00:00Z' });
    assert.equal(hold.debitMinor, 34120);
    // 超额占用被拒（cap 50000，已占 40000，再锁 20000 超限）
    await assert.rejects(
      lockFx({ bankBase: h.bankBase, ref: 'H4', quoteId: 'FX-G1', invoiceMinor: 20000, at: '2026-11-25T11:00:00Z' }),
      /额度/,
    );
  } finally {
    await h.close();
  }
});

test('掉线重查不重复出账：X-Lab-Drop 后对端已受理则沿用原批次', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
    buildBatch({ batch: 'B-DROP', plant: 'BRI', currency: 'EUR', payableIds: [entries[0]!.id] });
    const batch = await submitBatch(h.bankBase, 'B-DROP', true); // 模拟受理时掉线
    assert.equal(batch.status, 'ACCEPTED');
    const remote = await get(`${h.bankBase}/v2/batches/B-DROP`);
    assert.equal(remote.status, 200);
    assert.equal(remote.json.items.length, 1);
  } finally {
    await h.close();
  }
});

test('InvoiceResponse 经供方通道送达，发送回执不冒充业务状态', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const result = await sendInvoiceResponse({
      supplierBase: h.supplierBase,
      invoiceId: 'INV-57',
      responseId: 'IRES-57',
      code: 'UQ',
      at: '2026-11-24T12:00:00Z',
      note: '部分数量等待运输证据',
    });
    assert.match(result.xml, /ApplicationResponse/);
    const remote = await get(`${h.supplierBase}/dispatch/IRES-57`);
    assert.equal(remote.json.kind, 'ApplicationResponse');
    assert.equal(store.invoices.get('INV-57')!.responses[0]!.code, 'UQ');
    assert.equal(store.invoices.get('INV-57')!.status, 'UNDER_QUERY');
  } finally {
    await h.close();
  }
});

test('订正补退使用原笔凭据且必须为已 BOOKED，不能跨厂跨币抵消', async () => {
  const h = await startHarness();
  try {
    fullFlow();
    ingestInvoice(example('invoice.xml'), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-57', '2026-11-24T09:00:00Z');
    const batch = buildBatch({ batch: 'B-CORR', plant: 'BRI', currency: 'EUR', payableIds: [entries[0]!.id] });
    await submitBatch(h.bankBase, 'B-CORR');
    const paymentId = batch.items[0]!.paymentId;
    // 未 BOOKED 不能办补退
    assert.throws(() => correctionPayment({ batch: 'B-REF-1', originalPaymentId: paymentId, minor: -100, plant: 'BRI' }), /BOOKED/);
    await post(`${h.hub}/payments/${paymentId}/settle`, JSON.stringify({ status: 'BOOKED', receipt: 'EB-77', at: '2026-11-27T12:00:00Z' }));
    const correction = correctionPayment({ batch: 'B-REF-2', originalPaymentId: paymentId, minor: -500, plant: 'BRI' });
    assert.equal(correction.items[0]!.original, paymentId);
    assert.equal(correction.items[0]!.supplier, entries[0]!.supplier);
    const recon = fxReconciliation(paymentId);
    assert.equal(recon.originalInvoiceMinor, entries[0]!.remainingMinor);
  } finally {
    await h.close();
  }
});

void BRI;
