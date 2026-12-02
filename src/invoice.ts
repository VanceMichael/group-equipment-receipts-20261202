import { child, childText, children, endpointId, findAll, findFirst, findText, parseUbl, type UblNode } from './xml.ts';
import { store } from './store.ts';
import { allocateByWeight, lineNetMinor, taxMinor, toMinor } from './money.ts';
import type {
  AllocationReason,
  InvoiceDoc,
  InvoiceLine,
  LineAllocation,
  PayableEntry,
  ReceiptClaim,
} from './types.ts';

type Allowance = { amountMinor: number; vat: 'S' | 'Z'; rate: number; reason?: string };

/** 仅支持合成数据的 S 与 Z 税类；优先取节点自身/最近的税务分类，避免命中 TaxTotal 顶层 */
function vatOf(node: UblNode): { vat: 'S' | 'Z'; rate: number } {
  const own = child(node, 'ClassifiedTaxCategory') ?? child(node, 'TaxCategory') ?? findFirst(node, 'ClassifiedTaxCategory') ?? findFirst(node, 'TaxCategory');
  const idNode = own ? child(own, 'ID') : undefined;
  const percentNode = own ? child(own, 'Percent') : undefined;
  const id = idNode?.text;
  const percent = Number(percentNode?.text ?? '0');
  if (id !== 'S' && id !== 'Z') throw new Error(`不支持的税类 ${id ?? '缺失'}（试点仅 S/Z）`);
  return { vat: id, rate: percent };
}

function parseAllowances(root: UblNode, currency: string): { line: Map<string, number>; document: Allowance[] } {
  const line = new Map<string, number>();
  const document: Allowance[] = [];
  const lineLocal = root.local === 'Invoice' ? 'InvoiceLine' : 'CreditNoteLine';
  // 行级 AllowanceCharge（ChargeIndicator=false 为折扣）
  for (const il of children(root, lineLocal)) {
    const lineId = childText(il, 'ID') ?? '';
    for (const ac of children(il, 'AllowanceCharge')) {
      const charge = childText(ac, 'ChargeIndicator') === 'true';
      const amount = toMinor(childText(ac, 'Amount') ?? '0', currency);
      line.set(lineId, (line.get(lineId) ?? 0) + (charge ? amount : -amount));
    }
  }
  // 发票级 AllowanceCharge：只取根的直接子节点
  for (const ac of children(root, 'AllowanceCharge')) {
    const charge = childText(ac, 'ChargeIndicator') === 'true';
    const amount = toMinor(childText(ac, 'Amount') ?? '0', currency);
    const { vat, rate } = vatOf(ac);
    document.push({ amountMinor: charge ? amount : -amount, vat, rate, reason: findText(ac, 'AllowanceReason') });
  }
  return { line, document };
}

function parseLines(root: UblNode, currency: string, lineLocal: string, qtyLocal: string): InvoiceLine[] {
  const lineAllowances = parseAllowances(root, currency).line;
  return children(root, lineLocal).map(node => {
    const lineId = childText(node, 'ID') ?? '';
    const qtyNode = child(node, qtyLocal);
    const price = findText(node, 'PriceAmount') ?? '0';
    const qty = Number(qtyNode?.text ?? '0');
    const unitCode = qtyNode?.attrs.unitCode ?? 'PCE';
    const sellersId = findFirst(node, 'SellersItemIdentification');
    const item = sellersId ? childText(sellersId, 'ID') ?? '' : '';
    const { vat, rate } = vatOf(node);
    const computedNet = lineNetMinor(price, qty, currency) + (lineAllowances.get(lineId) ?? 0);
    return {
      lineId,
      item,
      qty,
      unitCode,
      price,
      netMinor: computedNet,
      vat,
      rate,
      taxMinor: taxMinor(computedNet, rate),
      orderLineId: findText(node, 'LineID'),
      allocatedAllowanceMinor: 0,
    };
  });
}

/** 接入 Peppol UBL Invoice 或 CreditNote；票面数学正确只是基本条件 */
export function ingestInvoice(xml: string, at: string): InvoiceDoc {
  const root = parseUbl(xml);
  const kind = root.local === 'Invoice' ? 'Invoice' : root.local === 'CreditNote' ? 'CreditNote' : (() => {
    throw new Error(`非发票类报文: ${root.local}`);
  })();
  const docId = childText(root, 'ID') ?? '';
  if (store.invoices.has(docId)) throw new Error(`票据 ${docId} 已存在`);
  const currency = childText(root, 'DocumentCurrencyCode') ?? '';
  const supplier = endpointId(findFirst(root, kind === 'Invoice' ? 'AccountingSupplierParty' : 'AccountingSupplierParty')!);
  const buyer = endpointId(findFirst(root, 'AccountingCustomerParty')!);
  const fw = store.framework;
  if (!fw) throw new Error('框架合同尚未装载');
  if (supplier !== fw.supplier) throw new Error('供应商不在框架合同范围');
  const buyerConf = fw.buyers[buyer];
  if (!buyerConf) throw new Error('买方无框架授权，不能产生应付款');
  const plant = buyerConf.plant;
  const orderId = findText(findFirst(root, 'OrderReference') ?? root, 'ID');
  const originalInvoiceId = findText(findFirst(root, 'BillingReference') ?? root, 'ID');
  if (kind === 'CreditNote' && !originalInvoiceId) throw new Error('CreditNote 必须引用此前 Invoice');
  if (kind === 'CreditNote' && !store.invoices.has(originalInvoiceId!)) throw new Error(`CreditNote 引用的原票 ${originalInvoiceId} 不存在`);

  const { document: docAllowances } = parseAllowances(root, currency);
  const lines = parseLines(root, currency, kind === 'Invoice' ? 'InvoiceLine' : 'CreditNoteLine', kind === 'Invoice' ? 'InvoicedQuantity' : 'CreditedQuantity');
  const lineExtension = lines.reduce((n, l) => n + l.netMinor, 0);
  const allowanceTotal = docAllowances.reduce((n, a) => n + a.amountMinor, 0);
  const taxExclusive = lineExtension + allowanceTotal;
  const tax = lines.reduce((n, l) => n + taxMinor(l.netMinor + l.allocatedAllowanceMinor, l.rate), 0);
  const taxInclusive = taxExclusive + tax;
  const prepayment = toMinor(findText(root, 'PrepaidAmount') ?? '0', currency);
  const payable = taxInclusive - prepayment;

  // ---- 票面数学、税额、货币核验（基本条件） ----
  const mathErrors: string[] = [];
  const stated = (local: string) => {
    const v = findText(root, local);
    return v === undefined ? undefined : toMinor(v, currency);
  };
  const compare = (label: string, actual: number, expected: number | undefined) => {
    if (expected !== undefined && actual !== expected) mathErrors.push(`${label} 票面 ${expected} 与计算 ${actual} 不符`);
  };
  compare('LineExtensionAmount', lineExtension, stated('LineExtensionAmount'));
  compare('TaxExclusiveAmount', taxExclusive, stated('TaxExclusiveAmount'));
  compare('TaxAmount', tax, stated('TaxAmount'));
  compare('TaxInclusiveAmount', taxInclusive, stated('TaxInclusiveAmount'));
  compare('PayableAmount', payable, stated('PayableAmount'));
  const subtotalCheck = findAll(root, 'TaxSubtotal').every(st => {
    const taxable = toMinor(findText(st, 'TaxableAmount') ?? '0', currency);
    const taxAmount = toMinor(findText(st, 'TaxAmount') ?? '0', currency);
    const { rate } = vatOf(st);
    return taxAmount === taxMinor(taxable, rate);
  });
  if (!subtotalCheck) mathErrors.push('TaxSubtotal 税额与税率不符');
  if (lines.some(l => l.vat !== 'S' && l.vat !== 'Z')) mathErrors.push('存在非 S/Z 税类行');

  const doc: InvoiceDoc = {
    docId,
    kind,
    issueDate: childText(root, 'IssueDate') ?? at.slice(0, 10),
    typeCode: childText(root, kind === 'Invoice' ? 'InvoiceTypeCode' : 'CreditNoteTypeCode') ?? '',
    currency,
    supplier,
    buyer,
    plant,
    orderId,
    contract: orderId ? store.orders.get(orderId)?.contract : undefined,
    originalInvoiceId,
    lines,
    documentAllowances: docAllowances,
    lineExtensionMinor: lineExtension,
    allowanceTotalMinor: allowanceTotal,
    taxExclusiveMinor: taxExclusive,
    taxMinor: tax,
    taxInclusiveMinor: taxInclusive,
    payableMinor: payable,
    prepaymentMinor: prepayment,
    mathOk: mathErrors.length === 0,
    mathErrors,
    status: mathErrors.length === 0 ? 'RECEIVED' : 'REJECTED',
    allocations: [],
    blockers: [],
    responses: [],
    receivedAt: at,
  };
  store.invoices.set(docId, doc);
  store.log('invoice', docId, { kind, plant, payable, mathOk: doc.mathOk });
  if (doc.mathOk) allocateInvoice(doc, at);
  return doc;
}

/**
 * 发票按行分配给具体可核对的收货和费用。
 * 多份部分发票同时占用同一接收凭据时，claimAvailable 保证待款不会被重复扣除。
 */
export function allocateInvoice(doc: InvoiceDoc, at: string): LineAllocation[] {
  if (!doc.mathOk) {
    doc.status = 'REJECTED';
    return [];
  }
  doc.blockers = [];
  doc.allocations = [];

  // 发票级折扣先按税种税率分组，再按参与行净额比例分摊；无可核对分摊则阻断受影响票款
  if (doc.allowanceTotalMinor !== 0) {
    const byTax = new Map<string, { amount: number; rate: number; members: InvoiceLine[] }>();
    for (const line of doc.lines) {
      const key = `${line.vat}:${line.rate}`;
      const group = byTax.get(key) ?? { amount: 0, rate: line.rate, members: [] };
      group.members.push(line);
      byTax.set(key, group);
    }
    for (const allowance of doc.documentAllowances) {
      const key = `${allowance.vat}:${allowance.rate}`;
      const group = byTax.get(key);
      if (!group) {
        doc.blockers.push({ reason: 'TAX', detail: `发票级折扣税类 ${key} 无对应发票行` });
        continue;
      }
      group.amount += allowance.amountMinor;
    }
    for (const group of byTax.values()) {
      const weights = group.members.map(l => Math.max(0, l.netMinor));
      if (group.amount !== 0 && weights.reduce((a, b) => a + b, 0) === 0) {
        doc.blockers.push({ reason: 'TAX', detail: '发票级折扣尚无可核对的参与金额，受影响票款不可先释放' });
        continue;
      }
      const shares = allocateByWeight(group.amount, weights);
      group.members.forEach((line, idx) => {
        line.allocatedAllowanceMinor = shares[idx] ?? 0;
      });
    }
  }

  for (const line of doc.lines) {
    const allocation: LineAllocation = {
      lineId: line.lineId,
      approvedQty: 0,
      approvedNetMinor: 0,
      approvedTaxMinor: 0,
      pendingQty: line.qty,
      pendingReasons: [],
      claimUsage: [],
    };
    const frameworkItem = store.framework?.items[line.item];
    if (!frameworkItem) {
      allocation.pendingReasons.push({ reason: 'CORRECTION', detail: `物料 ${line.item} 不在框架目录`, qty: line.qty });
      doc.allocations.push(allocation);
      continue;
    }
    if (line.unitCode !== frameworkItem.unit) {
      allocation.pendingReasons.push({ reason: 'CORRECTION', detail: `单位 ${line.unitCode} 与合同 ${frameworkItem.unit} 不符`, qty: line.qty });
      doc.allocations.push(allocation);
      continue;
    }
    if (line.vat !== frameworkItem.vat || line.rate !== frameworkItem.rate) {
      allocation.pendingReasons.push({ reason: 'TAX', detail: `税务口径 ${line.vat}/${line.rate} 与合同 ${frameworkItem.vat}/${frameworkItem.rate} 不符`, qty: line.qty });
      doc.allocations.push(allocation);
      continue;
    }

    // 只匹配本厂、同订单行、同物料、未撤销且仍有可占用余量的接收凭据
    const candidates = store.claims.filter(
      c =>
        !c.revoked &&
        c.plant === doc.plant &&
        c.item === line.item &&
        (!doc.orderId || c.orderId === doc.orderId) &&
        (!line.orderLineId || c.lineId === line.orderLineId) &&
        (store.claimAvailable.get(c.id) ?? 0) > 0,
    );
    let need = line.qty;
    for (const claim of candidates) {
      if (need === 0) break;
      // 价格口径：发票单价必须等于该凭据签收当时有效的接受价格
      if (claim.priceAtAccept !== line.price) {
        allocation.pendingReasons.push({
          reason: 'PRICE',
          detail: `凭据 ${claim.id} 接受价 ${claim.priceAtAccept} 与发票价 ${line.price} 不符`,
          qty: Math.min(need, store.claimAvailable.get(claim.id) ?? 0),
        });
        continue;
      }
      const take = Math.min(need, store.claimAvailable.get(claim.id) ?? 0);
      store.occupyClaim(claim.id, take);
      allocation.claimUsage.push({ claimId: claim.id, plant: claim.plant, qtyPce: take });
      allocation.approvedQty += take;
      need -= take;
    }
    if (need > 0) {
      const reason: AllocationReason = candidates.some(c => c.priceAtAccept !== line.price) ? 'PRICE' : 'TRANSPORT';
      allocation.pendingReasons.push({
        reason,
        detail: reason === 'PRICE' ? '剩余数量无有效价格匹配，等待供应商订正' : '差运输/收货证据：尚无本厂有效接收凭据',
        qty: need,
      });
    }
    allocation.pendingQty = line.qty - allocation.approvedQty;
    if (allocation.approvedQty > 0) {
      const unitNet = lineNetMinor(line.price, 1, doc.currency);
      const allowancePerUnit = line.qty > 0 ? Math.round(line.allocatedAllowanceMinor / line.qty) : 0;
      allocation.approvedNetMinor = unitNet * allocation.approvedQty + allowancePerUnit * allocation.approvedQty;
      allocation.approvedTaxMinor = taxMinor(allocation.approvedNetMinor, line.rate);
    }
    doc.allocations.push(allocation);
  }

  const allApproved = doc.allocations.every(a => a.pendingQty === 0 && a.pendingReasons.length === 0);
  const anyApproved = doc.allocations.some(a => a.approvedQty > 0);
  if (doc.blockers.length > 0) doc.status = 'UNDER_QUERY';
  else if (allApproved) doc.status = 'IN_PROCESS';
  else if (anyApproved) doc.status = 'UNDER_QUERY'; // 合成合同允许先结独立满足的部分，其余挂起
  else doc.status = 'UNDER_QUERY';
  store.log('invoice-allocated', doc.docId, {
    status: doc.status,
    approved: doc.allocations.map(a => ({ line: a.lineId, qty: a.approvedQty, pending: a.pendingQty })),
    at,
  });
  return doc.allocations;
}

/** 无条件批准净额：买方合同号、真实收货权利和金额都正确后才能批准 */
export function approveInvoice(docId: string, at: string): PayableEntry[] {
  const doc = store.invoices.get(docId);
  if (!doc) throw new Error(`票据 ${docId} 不存在`);
  if (!doc.mathOk) throw new Error('票面数学不正确，不能批准');
  if (doc.blockers.length > 0) throw new Error('发票存在阻断项，不能整票批准');
  if (doc.status === 'ACCEPTED' || doc.status === 'PAID' || doc.status === 'PAYMENT_STARTED') {
    throw new Error(`票据 ${docId} 已批准`);
  }
  if (doc.allocations.every(a => a.approvedQty === 0)) {
    throw new Error('票据没有任何已独立满足的收货，不能批准付款');
  }
  const created: PayableEntry[] = [];
  const sign = doc.kind === 'CreditNote' ? -1 : 1;
  for (const allocation of doc.allocations.filter(a => a.approvedQty > 0)) {
    const line = doc.lines.find(l => l.lineId === allocation.lineId)!;
    const account = pickAccount(doc, at);
    const gross = (allocation.approvedNetMinor + allocation.approvedTaxMinor) * sign;
    const net = allocation.approvedNetMinor * sign;
    const tax = allocation.approvedTaxMinor * sign;
    // 预付款分笔抵扣：只在批准时实际占用，待款不能算成已扣除
    let prepayUsed = 0;
    if (sign > 0) {
      const available = store.availablePrepayment(doc.supplier, doc.currency, doc.plant);
      prepayUsed = Math.min(available, gross);
      if (prepayUsed > 0 && store.prepayment) {
        store.prepayment.usages.push({ payableId: `PY-${docId}-${line.lineId}`, invoiceId: docId, minor: prepayUsed, at, reversed: false });
      }
    }
    const entry: PayableEntry = {
      id: `PY-${docId}-${line.lineId}`,
      plant: doc.plant,
      supplier: doc.supplier,
      currency: doc.currency,
      account,
      invoiceId: docId,
      lineId: line.lineId,
      netMinor: net,
      taxMinor: tax,
      grossMinor: gross,
      createdAt: at,
      prepaymentUsedMinor: prepayUsed,
      remainingMinor: gross - prepayUsed,
      settled: false,
    };
    if (store.payables.some(p => p.id === entry.id)) throw new Error(`应付项 ${entry.id} 已存在`);
    store.payables.push(entry);
    created.push(entry);
  }
  doc.status = doc.allocations.some(a => a.pendingQty > 0) ? 'UNDER_QUERY' : 'ACCEPTED';
  store.log('invoice-approved', docId, { payables: created.map(p => p.id), at });
  return created;
}

/** 收款账户：出具合同组织申请并经当地应付复核；新账号不追改已外发付款 */
export function pickAccount(doc: InvoiceDoc, at: string): string {
  const verified = store.verifiedAccount(doc.supplier, doc.currency, doc.plant, at);
  if (!verified) throw new Error(`工厂 ${doc.plant} 无有效已核供应方账户（币种 ${doc.currency}）`);
  return verified.account;
}

/** 撤销批准：释放接收凭据与预付款占用，但不冒充资金端已释放 */
export function reverseApproval(docId: string, at: string): void {
  const doc = store.invoices.get(docId);
  if (!doc) throw new Error(`票据 ${docId} 不存在`);
  const entries = store.payables.filter(p => p.invoiceId === docId);
  for (const entry of entries) {
    if (entry.settled) throw new Error(`应付项 ${entry.id} 已交资金端，不能仅做账面撤销`);
  }
  // 先记下本次票据占用的全部凭据（重新分配会清空 claimUsage，必须先释放）
  const occupied = doc.allocations.flatMap(a => a.claimUsage.map(u => ({ ...u })));
  for (const usage of occupied) {
    store.releaseClaim(usage.claimId, usage.qtyPce);
  }
  if (store.prepayment) {
    for (const usage of store.prepayment.usages.filter(u => u.invoiceId === docId && !u.reversed)) {
      usage.reversed = true;
    }
  }
  store.payables = store.payables.filter(p => p.invoiceId !== docId);
  doc.status = 'UNDER_QUERY';
  store.log('invoice-approval-reversed', docId, { at });
  allocateInvoice(doc, at);
}

/** 待核实票款解释：差运输证据 / 差有效价格 / 税务口径不符 / 等待供应商订正 */
export function explainPending(docId: string): { lineId: string; reasons: LineAllocation['pendingReasons']; blockers: InvoiceDoc['blockers'] }[] {
  const doc = store.invoices.get(docId);
  if (!doc) throw new Error(`票据 ${docId} 不存在`);
  return doc.allocations.map(a => ({ lineId: a.lineId, reasons: a.pendingReasons, blockers: doc.blockers }));
}

export function claimUsagesOf(claim: ReceiptClaim): { invoiceId: string; lineId: string; qtyPce: number }[] {
  const out: { invoiceId: string; lineId: string; qtyPce: number }[] = [];
  for (const doc of store.invoices.values()) {
    for (const a of doc.allocations) {
      for (const u of a.claimUsage.filter(x => x.claimId === claim.id)) {
        out.push({ invoiceId: doc.docId, lineId: a.lineId, qtyPce: u.qtyPce });
      }
    }
  }
  return out;
}
