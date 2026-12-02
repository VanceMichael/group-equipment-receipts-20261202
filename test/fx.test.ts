import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { bootstrapReference, example, get, post, startHarness, type Harness } from './helpers.ts';
import { store } from '../src/store.ts';
import { ingestDespatch, ingestOrder, ingestOrderResponse } from '../src/orders.ts';
import { ingestGateEvent } from '../src/warehouse.ts';
import { approveInvoice, ingestInvoice } from '../src/invoice.ts';
import { buildFxBatch, fxReconciliation, lockFx, submitBatch, syncPayment } from '../src/payments.ts';

beforeEach(() => bootstrapReference());

/** 仅构造 GHE 厂的订单、受理与一张 GHE 接收凭据（不走跨厂移交） */
function gheFlow(): void {
  const order = example('order.xml')
    .replaceAll('7300010000001', '7300010000002')
    .replaceAll('<cbc:Name>BRI</cbc:Name>', '<cbc:Name>GHE</cbc:Name>')
    .replaceAll('PO-904', 'PO-905')
    .replace('>52<', '>40<');
  ingestOrder(order, '2026-11-22T08:00:00Z');
  const response = example('order-response.xml')
    .replaceAll('7300010000001', '7300010000002')
    .replaceAll('<cbc:Name>BRI</cbc:Name>', '<cbc:Name>GHE</cbc:Name>')
    .replaceAll('PO-904', 'PO-905')
    .replace('>47<', '>40<');
  ingestOrderResponse(response, '2026-11-22T09:00:00Z');
  const despatch = example('despatch.xml')
    .replaceAll('7300010000001', '7300010000002')
    .replaceAll('<cbc:Name>BRI</cbc:Name>', '<cbc:Name>GHE</cbc:Name>')
    .replaceAll('PO-904', 'PO-905')
    .replace('>24<', '>10<');
  ingestDespatch(despatch, '2026-11-23T09:30:00Z');
  // GHE 直接签收 10 件
  ingestGateEvent({
    warehouse: 'GHE', seq: 1, operation: 'ARRIVED', orderId: 'PO-905', lineId: '01',
    pallet: 'PN-82', item: 'F-5', qty: 10, unit: 'PCE', at: '2026-11-23T10:00:00Z',
  }, '2026-11-23T10:00:00Z');
  ingestGateEvent({
    warehouse: 'GHE', seq: 2, operation: 'ACCEPT', orderId: 'PO-905', lineId: '01',
    pallet: 'PN-82', item: 'F-5', qty: 10, unit: 'PCE', at: '2026-11-23T11:00:00Z',
  }, '2026-11-23T11:00:00Z');
}

function gheInvoice(qty: number): string {
  const net = qty * 33.75;
  const netStr = net.toFixed(2);
  const tax = Math.round(net * 100 * 0.21) / 100;
  const gross = net + tax;
  return example('invoice.xml')
    .replaceAll('7300010000001', '7300010000002')
    .replaceAll('<cbc:Name>BRI</cbc:Name>', '<cbc:Name>GHE</cbc:Name>')
    .replaceAll('PO-904', 'PO-905')
    .replaceAll('INV-57', 'INV-70')
    .replace('<cbc:BuyerReference>BRI</cbc:BuyerReference>', '<cbc:BuyerReference>GHE</cbc:BuyerReference>')
    .replace('<cbc:InvoicedQuantity unitCode="PCE">18</cbc:InvoicedQuantity>', `<cbc:InvoicedQuantity unitCode="PCE">${qty}</cbc:InvoicedQuantity>`)
    .replaceAll('607.50', netStr)
    .replaceAll('127.58', tax.toFixed(2))
    .replaceAll('735.08', gross.toFixed(2));
}

test('进口换汇：锁定→带 fxHold 批次→双币到账独立核对，换汇不是发票订正', async () => {
  const h: Harness = await startHarness();
  try {
    gheFlow();
    const doc = ingestInvoice(gheInvoice(10), '2026-11-24T08:00:00Z');
    assert.equal(doc.mathOk, true);
    assert.equal(doc.allocations[0]!.approvedQty, 10);
    const entries = approveInvoice('INV-70', '2026-11-24T09:00:00Z');
    const payable = entries[0]!;
    // 预付款 ADV-17 在 BRI，GHE 无抵扣，全额待付
    assert.equal(payable.prepaymentUsedMinor, 0);
    const amount = payable.remainingMinor;

    // 在 FX-G1（GBP）期限内锁定，金额与付款项独立核对一致
    const hold = await lockFx({
      bankBase: h.bankBase, ref: 'HOLD-G1-1', quoteId: 'FX-G1', invoiceMinor: amount,
      at: '2026-11-25T10:00:00Z', plant: 'GHE', supplier: payable.supplier,
    });
    assert.equal(hold.invoiceMinor, amount);
    assert.equal(hold.debitMinor, Math.round((amount * 853) / 1000));

    const batch = buildFxBatch({ batch: 'B-FX-1', holdRef: hold.ref, payableId: payable.id });
    assert.equal(batch.currency, 'EUR'); // 批次币种仍是票据币种
    assert.equal(batch.items[0]!.fxHold, hold.ref);

    // 同一锁定不能用于另一个付款项（hold 已绑定到上一批次的付款）
    assert.throws(
      () => buildFxBatch({ batch: 'B-FX-DUP', holdRef: hold.ref, payableId: payable.id }),
      /已用于另一付款项/,
    );
    await submitBatch(h.bankBase, 'B-FX-1');
    const paymentId = batch.items[0]!.paymentId;

    // 双币实际到账：发票币与扣款币分别记录
    await post(`${h.hub}/payments/${paymentId}/settle`, JSON.stringify({
      status: 'BOOKED', receipt: 'EB-FX-1', at: '2026-11-25T12:00:00Z',
      bookedInvoiceMinor: amount, bookedDebitMinor: hold.debitMinor,
    }));
    const payment = await syncPayment(h.bankBase, paymentId);
    assert.equal(payment.bookedInvoiceMinor, amount);
    assert.equal(payment.bookedDebitMinor, hold.debitMinor);
    assert.equal(payment.debitCurrency, 'GBP');

    // 对账保留原票据金额、双币扣收与差额（换汇不是发票订正）
    const recon = fxReconciliation(paymentId);
    assert.equal(recon.originalInvoiceMinor, amount);
    assert.equal(recon.bookedDebitMinor, hold.debitMinor);
    assert.equal(recon.differenceInvoiceMinor, 0);

    // 资金端确实记录了该锁定
    assert.equal((await get(`${h.bankBase}/v2/fx-holds/HOLD-G1-1`)).status, 200);
  } finally {
    await h.close();
  }
});

test('换汇锁定后银行状态未明，不影响其他已确证部分', async () => {
  const h = await startHarness();
  try {
    gheFlow();
    ingestInvoice(gheInvoice(10), '2026-11-24T08:00:00Z');
    const entries = approveInvoice('INV-70', '2026-11-24T09:00:00Z');
    const amount = entries[0]!.remainingMinor;
    // 掉线锁定：对端实际已锁定，重查可确认，不阻塞其他业务
    const hold = await lockFx({
      bankBase: h.bankBase, ref: 'HOLD-DROP', quoteId: 'FX-G1', invoiceMinor: amount,
      at: '2026-11-25T10:00:00Z', plant: 'GHE', supplier: entries[0]!.supplier, drop: true,
    });
    assert.equal(hold.locked, true);
    // 其他查询仍正常
    assert.equal((await get(`${h.hub}/invoices/INV-70`)).status, 200);
  } finally {
    await h.close();
  }
});

void store;
