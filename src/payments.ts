import { store } from './store.ts';
import { bankClient, type HttpResult } from './peers.ts';
import type { FxHold, FxQuote, PayableEntry, PaymentBatch, PaymentItem, PaymentStatus, PlantCode } from './types.ts';

/** 换汇报价四舍五入：每一最小发票币单位所需扣款币单位 */
export function debitForQuote(quote: FxQuote, invoiceMinor: number): number {
  return Math.round((invoiceMinor * quote.rateNum) / quote.rateDen);
}

/** 组装付款批次：同一厂、同一币种、已批准且未结清的应付项；常规付款只可从同币种账户支付 */
export function buildBatch(input: {
  batch: string;
  plant: PlantCode;
  currency: string;
  payableIds: string[];
}): PaymentBatch {
  if (store.batches.has(input.batch)) throw new Error(`批次 ${input.batch} 已存在`);
  const items: PaymentItem[] = [];
  for (const id of input.payableIds) {
    const entry = store.payables.find(p => p.id === id);
    if (!entry) throw new Error(`应付项 ${id} 不存在`);
    if (entry.plant !== input.plant || entry.currency !== input.currency) {
      throw new Error(`应付项 ${id} 的厂别/币种与批次不一致`);
    }
    if (entry.remainingMinor === 0) continue; // 已被预付款全额覆盖，无需出账
    if (entry.settled) throw new Error(`应付项 ${id} 已结清`);
    items.push({
      paymentId: `PAY-${id}`,
      supplier: entry.supplier,
      account: entry.account,
      minor: entry.remainingMinor,
      invoice: entry.invoiceId,
    });
  }
  if (items.length === 0) throw new Error('批次内没有需要出账的付款项');
  const batch: PaymentBatch = { batch: input.batch, plant: input.plant, currency: input.currency, items, status: 'BUILT' };
  store.batches.set(input.batch, batch);
  store.log('batch-built', input.batch, { items: items.map(i => i.paymentId) });
  return batch;
}

/**
 * 提交资金端。受理前可撤回整个批次；掉线时由客户端重查，
 * 对端已受理则以对端凭据为准，不重复出账。
 */
export async function submitBatch(bankBase: string, batchId: string, drop = false): Promise<PaymentBatch> {
  const batch = store.batches.get(batchId);
  if (!batch) throw new Error(`批次 ${batchId} 不存在`);
  if (batch.status === 'WITHDRAWN') throw new Error('批次已撤回');
  const payload = { plant: batch.plant, currency: batch.currency, items: batch.items };
  const result = await bankClient(bankBase).submitBatch(batchId, payload, drop);
  if (result.status === 409) {
    const remote = result.body as { items?: PaymentItem[] };
    if (JSON.stringify(remote?.items) !== JSON.stringify(batch.items)) throw new Error('资金端批次内容冲突');
  } else if (result.status < 200 || result.status >= 300) {
    batch.status = 'SUBMIT_FAILED';
    throw new Error(`资金端拒绝批次（${result.status}）`);
  }
  batch.status = 'ACCEPTED';
  batch.submittedAt = new Date().toISOString();
  batch.bankReceipt = result.body;
  for (const item of batch.items) {
    if (!store.payments.has(item.paymentId)) {
      store.payments.set(item.paymentId, { paymentId: item.paymentId, batch: batchId, status: 'PENDING', request: item });
    }
    const entry = store.payables.find(p => `PAY-${p.id}` === item.paymentId);
    if (entry) entry.settled = true;
  }
  store.log('batch-submitted', batchId, { status: batch.status });
  return batch;
}

/** 资金端受理前撤回整个批次；明确拒绝/未提交分项可换独立批处理 */
export function withdrawBatch(batchId: string): PaymentBatch {
  const batch = store.batches.get(batchId);
  if (!batch) throw new Error(`批次 ${batchId} 不存在`);
  if (batch.status === 'ACCEPTED') throw new Error('资金端已受理，不能撤回整批，只能查逐笔状态');
  batch.status = 'WITHDRAWN';
  for (const item of batch.items) {
    const entry = store.payables.find(p => `PAY-${p.id}` === item.paymentId);
    if (entry) entry.settled = false;
  }
  store.log('batch-withdrawn', batchId, {});
  return batch;
}

/** 同步逐笔状态：是否最终支付只能查资金端，批次受理不等于到账 */
export async function syncPayment(bankBase: string, paymentId: string): Promise<PaymentStatus> {
  const local = store.payments.get(paymentId);
  if (!local) throw new Error(`付款 ${paymentId} 不存在`);
  const result = await bankClient(bankBase).fetchPayment(paymentId);
  if (result.status !== 200) throw new Error(`资金端查询失败（${result.status}）`);
  const remote = result.body as PaymentStatus;
  local.status = remote.status;
  local.receipt = remote.receipt;
  local.at = remote.at;
  local.bookedInvoiceMinor = remote.bookedInvoiceMinor;
  local.bookedDebitMinor = remote.bookedDebitMinor;
  local.debitCurrency = remote.debitCurrency;
  if (remote.status === 'BOOKED') {
    const doc = store.invoices.get(local.request.invoice);
    if (doc && doc.status !== 'PAID') doc.status = 'PAYMENT_STARTED';
  }
  store.log('payment-synced', paymentId, { status: local.status });
  return local;
}

/** 实验室模拟到账/失败后同步 */
export async function settlePayment(bankBase: string, paymentId: string, status: 'BOOKED' | 'FAILED', receipt: string, at: string, fxBooked?: { invoice: number; debit: number }): Promise<PaymentStatus> {
  const payload: Record<string, unknown> = { status, receipt, at };
  if (fxBooked) {
    payload.bookedInvoiceMinor = fxBooked.invoice;
    payload.bookedDebitMinor = fxBooked.debit;
  }
  const result = await bankClient(bankBase).settle(paymentId, payload);
  if (result.status < 200 || result.status >= 300) throw new Error(`到账模拟失败（${result.status}）`);
  return syncPayment(bankBase, paymentId);
}

/**
 * 收货质检撤销签认数量时，经办员需要知道可停止金额与已不可撤回金额：
 * 从票据和实收记录找回原来的一次承诺。
 */
export function stopAnalysis(claimId: string): {
  claimId: string;
  stoppable: { payableId: string; paymentId?: string; minor: number; status?: string }[];
  irreversible: { paymentId: string; minor: number; receipt?: string }[];
} {
  const claim = store.claims.find(c => c.id === claimId);
  if (!claim) throw new Error(`接收凭据 ${claimId} 不存在`);
  const impacted: { invoiceId: string; qty: number }[] = [];
  for (const doc of store.invoices.values()) {
    for (const allocation of doc.allocations) {
      for (const usage of allocation.claimUsage.filter(u => u.claimId === claimId)) {
        impacted.push({ invoiceId: doc.docId, qty: usage.qtyPce });
      }
    }
  }
  const stoppable: { payableId: string; paymentId?: string; minor: number; status?: string }[] = [];
  const irreversible: { paymentId: string; minor: number; receipt?: string }[] = [];
  for (const { invoiceId } of impacted) {
    for (const entry of store.payables.filter(p => p.invoiceId === invoiceId)) {
      const paymentId = `PAY-${entry.id}`;
      const payment = store.payments.get(paymentId);
      if (!payment || payment.status === 'PENDING' || payment.status === 'FAILED') {
        stoppable.push({ payableId: entry.id, paymentId, minor: entry.remainingMinor, status: payment?.status });
      } else if (payment.status === 'BOOKED') {
        irreversible.push({ paymentId, minor: entry.remainingMinor, receipt: payment.receipt });
      }
    }
  }
  return { claimId, stoppable, irreversible };
}

/**
 * 锁定换汇报价。引用限本厂、供应方、分别匹配的币种和账户；
 * 只在报价期限内、按上限接受；同一报价引用不能用于另一个付款项。
 */
export async function lockFx(input: {
  bankBase: string;
  ref: string;
  quoteId: string;
  invoiceMinor: number;
  at: string;
  drop?: boolean;
  /** 发起锁定的付款厂与供应方，须与报价标明的一致 */
  plant?: PlantCode;
  supplier?: string;
}): Promise<FxHold> {
  const quote = store.fxQuotes.find(q => q.id === input.quoteId);
  if (!quote) throw new Error(`换汇报价 ${input.quoteId} 不存在`);
  if (input.plant && quote.plant !== input.plant) {
    throw new Error(`报价 ${quote.id} 属于 ${quote.plant}，不能用于 ${input.plant} 的付款项`);
  }
  if (input.supplier && quote.supplier !== input.supplier) {
    throw new Error(`报价 ${quote.id} 标明的供应方与付款项不符`);
  }
  if (Date.parse(input.at) < Date.parse(quote.from) || Date.parse(input.at) >= Date.parse(quote.until)) {
    throw new Error('报价不在有效期限内');
  }
  const reserved = [...store.fxHolds.values()].filter(h => h.quote === quote.id && h.locked).reduce((n, h) => n + h.invoiceMinor, 0);
  if (reserved + input.invoiceMinor > quote.invoiceCap) throw new Error('剩余未独立批准的发票金额不能占用同一报价额度');
  const debitMinor = debitForQuote(quote, input.invoiceMinor);
  const payload = {
    quote: quote.id,
    plant: quote.plant,
    supplier: quote.supplier,
    accounts: { beneficiary: quote.beneficiary, debit: quote.debitAccount },
    invoiceMinor: input.invoiceMinor,
    debitMinor,
    at: input.at,
  };
  const result: HttpResult = await bankClient(input.bankBase).lockFx(input.ref, payload, input.drop);
  if (result.status < 200 || result.status >= 300) throw new Error(`换汇锁定失败（${result.status}）`);
  const hold: FxHold = {
    ref: input.ref,
    quote: quote.id,
    plant: quote.plant,
    supplier: quote.supplier,
    accounts: payload.accounts,
    invoiceMinor: input.invoiceMinor,
    debitMinor,
    at: input.at,
    locked: true,
  };
  store.fxHolds.set(input.ref, hold);
  store.log('fx-locked', input.ref, { quote: quote.id, invoiceMinor: input.invoiceMinor, debitMinor });
  return hold;
}

/** 带换汇锁定的付款项：批次 currency 仍为票据币种 EUR，资金端按报价记录扣款币 */
export function buildFxBatch(input: { batch: string; holdRef: string; payableId: string }): PaymentBatch {
  const hold = store.fxHolds.get(input.holdRef);
  if (!hold || !hold.locked) throw new Error('换汇锁定不存在或未锁定');
  if (hold.paymentId) throw new Error('该换汇锁定已用于另一付款项');
  const entry = store.payables.find(p => p.id === input.payableId);
  if (!entry) throw new Error(`应付项 ${input.payableId} 不存在`);
  if (entry.plant !== hold.plant || entry.supplier !== hold.supplier) throw new Error('换汇锁定与付款项厂别/供方不符');
  if (entry.remainingMinor !== hold.invoiceMinor) throw new Error('换汇锁定金额必须与付款项发票币金额独立核对一致');
  const item: PaymentItem = {
    paymentId: `PAY-${entry.id}-FX`,
    supplier: entry.supplier,
    account: hold.accounts.beneficiary,
    minor: entry.remainingMinor,
    invoice: entry.invoiceId,
    fxHold: hold.ref,
  };
  const batch: PaymentBatch = {
    batch: input.batch,
    plant: entry.plant,
    currency: entry.currency,
    items: [item],
    status: 'BUILT',
  };
  store.batches.set(input.batch, batch);
  hold.paymentId = item.paymentId;
  store.log('fx-batch-built', input.batch, { hold: hold.ref, paymentId: item.paymentId });
  return batch;
}

/**
 * 已付款订正：补退使用原笔凭据和同一所属实体、收款方及币种；
 * 不能拿另一工厂或另一币种的应付款抵消。负数分项要求原笔已 BOOKED。
 */
export function correctionPayment(input: {
  batch: string;
  originalPaymentId: string;
  minor: number;
  plant: PlantCode;
}): PaymentBatch {
  const original = store.payments.get(input.originalPaymentId);
  if (!original) throw new Error(`原付款 ${input.originalPaymentId} 不存在`);
  if (original.status !== 'BOOKED') throw new Error('只有已 BOOKED 的原笔才能办理定向补退');
  if (input.minor >= 0) throw new Error('订正付款必须为负数（退款/冲销）');
  const item: PaymentItem = {
    paymentId: `PAY-CORR-${input.batch}`,
    supplier: original.request.supplier,
    account: original.request.account,
    minor: input.minor,
    invoice: original.request.invoice,
    original: input.originalPaymentId,
    ...(original.request.fxHold ? { fxHold: original.request.fxHold } : {}),
  };
  const batch: PaymentBatch = {
    batch: input.batch,
    plant: input.plant,
    currency: store.batches.get(original.batch)!.currency,
    items: [item],
    status: 'BUILT',
  };
  store.batches.set(input.batch, batch);
  store.log('correction-built', input.batch, { original: input.originalPaymentId, minor: input.minor });
  return batch;
}

/** 换汇不是发票订正：返回原票据金额、银行双币实际扣收及应补退差别 */
export function fxReconciliation(paymentId: string): {
  invoiceId: string;
  originalInvoiceMinor: number;
  bookedInvoiceMinor?: number;
  bookedDebitMinor?: number;
  debitCurrency?: string;
  differenceInvoiceMinor?: number;
} {
  const payment = store.payments.get(paymentId);
  if (!payment) throw new Error(`付款 ${paymentId} 不存在`);
  const originalInvoiceMinor = payment.request.minor;
  const difference =
    payment.bookedInvoiceMinor === undefined ? undefined : payment.bookedInvoiceMinor - originalInvoiceMinor;
  return {
    invoiceId: payment.request.invoice,
    originalInvoiceMinor,
    bookedInvoiceMinor: payment.bookedInvoiceMinor,
    bookedDebitMinor: payment.bookedDebitMinor,
    debitCurrency: payment.debitCurrency,
    differenceInvoiceMinor: difference,
  };
}
