import { store } from './store.ts';
import type { PeriodEvidence, PlantCode } from './types.ts';

/**
 * 月底按原税期（出票日）生成已付与未结凭据。
 * 重新查待定交易不能令同一收货或信用余额多付——所有占用均来自唯一台账。
 * 年度、月度均按 UTC。
 */
export function closePeriod(period: string, at: string): PeriodEvidence {
  if (!/^\d{4}-(\d{2})$/.test(period)) throw new Error('税期格式应为 YYYY-MM（UTC）');
  const inPeriod = (issueDate: string) => issueDate.slice(0, 7) === period;
  const paid: PeriodEvidence['paid'] = [];
  const open: PeriodEvidence['open'] = [];

  for (const payment of store.payments.values()) {
    const doc = store.invoices.get(payment.request.invoice);
    if (!doc || !inPeriod(doc.issueDate)) continue;
    if (payment.status === 'BOOKED') {
      paid.push({
        paymentId: payment.paymentId,
        plant: store.batches.get(payment.batch)?.plant ?? doc.plant,
        invoice: doc.docId,
        grossMinor: payment.request.minor,
        currency: doc.currency,
      });
    }
  }
  for (const doc of store.invoices.values()) {
    if (!inPeriod(doc.issueDate)) continue;
    const bookedGross = [...store.payments.values()]
      .filter(p => p.request.invoice === doc.docId && p.status === 'BOOKED')
      .reduce((n, p) => n + p.request.minor, 0);
    const outstanding = doc.payableMinor - bookedGross;
    if (outstanding > 0) {
      open.push({ invoiceId: doc.docId, plant: doc.plant, grossMinor: outstanding, currency: doc.currency });
    }
  }
  const evidence: PeriodEvidence = { period, closedAt: at, paid, open };
  store.periods.set(period, evidence);
  store.log('period-closed', period, { paid: paid.length, open: open.length, at });
  return evidence;
}

/** 供应方视图：只看得到自己相关的订单受理、发货、票据回应与逐笔实效 */
export function supplierView(supplier: string) {
  return {
    orders: [...store.orders.values()]
      .filter(o => o.supplier === supplier)
      .map(o => ({
        orderId: o.orderId,
        plant: o.plant,
        status: o.status,
        lines: o.lines.map(l => ({
          lineId: l.lineId,
          item: l.item,
          versions: l.versions.map(v => ({
            version: v.version,
            qty: v.qty,
            price: v.price,
            responseCode: v.responseCode,
            responseQty: v.responseQty,
            responsePrice: v.responsePrice,
          })),
        })),
      })),
    despatches: [...store.despatches.values()].filter(d => d.supplier === supplier).map(d => ({
      docId: d.docId,
      orderId: d.orderId,
      shipment: d.shipmentId,
      lines: d.lines,
    })),
    invoices: [...store.invoices.values()]
      .filter(d => d.supplier === supplier)
      .map(d => ({
        docId: d.docId,
        kind: d.kind,
        status: d.status,
        payableMinor: d.payableMinor,
        currency: d.currency,
        responses: d.responses,
        allocations: d.allocations.map(a => ({
          lineId: a.lineId,
          approvedQty: a.approvedQty,
          pendingQty: a.pendingQty,
          pendingReasons: a.pendingReasons,
        })),
      })),
    payments: [...store.payments.values()]
      .filter(p => p.request.supplier === supplier)
      .map(p => ({
        paymentId: p.paymentId,
        status: p.status,
        minor: p.request.minor,
        currency: store.invoices.get(p.request.invoice)?.currency,
        receipt: p.receipt,
        at: p.at,
        bookedInvoiceMinor: p.bookedInvoiceMinor,
        bookedDebitMinor: p.bookedDebitMinor,
        debitCurrency: p.debitCurrency,
      })),
  };
}

/** 工厂视图：本厂授权与额度、订单承诺、接收凭据、票据与付款 */
export function plantView(plant: PlantCode) {
  return {
    plant,
    orders: [...store.orders.values()].filter(o => o.plant === plant).map(o => ({
      orderId: o.orderId,
      committedMinor: o.committedMinor,
      changePending: o.changePending,
      status: o.status,
    })),
    receipts: store.claims.filter(c => c.plant === plant).map(c => ({
      id: c.id,
      orderId: c.orderId,
      lineId: c.lineId,
      item: c.item,
      qtyPce: c.qtyPce,
      priceAtAccept: c.priceAtAccept,
      revoked: c.revoked,
      transferId: c.transferId,
      sourcePlant: c.sourcePlant,
      availablePce: store.claimAvailable.get(c.id) ?? 0,
    })),
    invoices: [...store.invoices.values()].filter(d => d.plant === plant).map(d => ({
      docId: d.docId,
      kind: d.kind,
      status: d.status,
      payableMinor: d.payableMinor,
      mathOk: d.mathOk,
      blockers: d.blockers,
    })),
    payables: store.payables.filter(p => p.plant === plant).map(p => ({
      id: p.id,
      invoiceId: p.invoiceId,
      grossMinor: p.grossMinor,
      prepaymentUsedMinor: p.prepaymentUsedMinor,
      remainingMinor: p.remainingMinor,
      settled: p.settled,
      account: p.account,
    })),
    payments: [...store.payments.values()].filter(p => store.batches.get(p.batch)?.plant === plant).map(p => ({
      paymentId: p.paymentId,
      batch: p.batch,
      status: p.status,
      minor: p.request.minor,
      receipt: p.receipt,
    })),
  };
}

/** 采购中心视图：两厂额度、跨厂移交、组套与全部事件 */
export function centerView() {
  return {
    budgets: Object.entries(store.framework?.buyers ?? {}).map(([endpoint, conf]) => {
      const used = [...store.orders.values()].filter(o => o.buyer === endpoint).reduce((n, o) => n + o.committedMinor, 0);
      return {
        endpoint,
        plant: conf.plant,
        budgetMinor: conf.budgetMinor,
        usedMinor: used,
        availableMinor: conf.budgetMinor - used,
      };
    }),
    transfers: store.claims.filter(c => c.kind === 'transfer-in').map(c => ({
      claimId: c.id,
      sourcePlant: c.sourcePlant,
      plant: c.plant,
      transferId: c.transferId,
      qtyPce: c.qtyPce,
    })),
    bundles: [...store.bundles.values()],
    prepayment: store.prepayment
      ? {
          reference: store.prepayment.reference,
          totalMinor: store.prepayment.totalMinor,
          availableMinor: store.availablePrepayment(store.prepayment.supplier, store.prepayment.currency, store.prepayment.plant),
          usages: store.prepayment.usages,
        }
      : undefined,
    fxHolds: [...store.fxHolds.values()],
    events: store.events,
  };
}
