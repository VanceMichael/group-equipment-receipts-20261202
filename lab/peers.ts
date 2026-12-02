import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

async function read(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  for await (const chunk of req) buffers.push(chunk);
  return Buffer.concat(buffers).toString();
}
const respond = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
function finish(req: IncomingMessage, res: ServerResponse, status: number, value: unknown) {
  if (status < 300 && req.headers['x-lab-drop'] === '1') return req.socket.destroy();
  return respond(res, status, value);
}
export function supplier() {
  const files = new Map<string, { id: string; kind: string; sha256: string; replies: string[] }>();
  return createServer(async (req, res) => {
    const match = /^\/(dispatch|lab\/replies)\/([A-Za-z0-9-]+)$/.exec(req.url ?? '');
    if (!match) return respond(res, 404, null);
    const area = match[1]!;
    const ref = match[2]!;
    const prior = files.get(ref);
    if (req.method === 'GET' && area === 'dispatch') return respond(res, prior ? 200 : 404, prior);
    if (req.method !== 'POST') return respond(res, 405, null);
    const wire = await read(req);
    if (area === 'lab/replies') {
      if (!prior) return respond(res, 404, null);
      if (!wire.trimStart().startsWith('<')) return respond(res, 422, null);
      if (!prior.replies.includes(wire)) prior.replies.push(wire);
      return respond(res, 201, { index: prior.replies.indexOf(wire) + 1 });
    }
    const id = req.headers['x-ubl-identity'];
    const kind = req.headers['x-ubl-type'];
    if (typeof id !== 'string' || typeof kind !== 'string' || !['Order','OrderChange','OrderCancellation','ApplicationResponse'].includes(kind) ||
        !wire.trimStart().startsWith('<')) return respond(res, 422, null);
    const sha256 = createHash('sha256').update(wire).digest('hex');
    if (prior && (prior.id !== id || prior.kind !== kind || prior.sha256 !== sha256)) return respond(res, 409, null);
    const record = prior ?? { id, kind, sha256, replies: [] };
    files.set(ref, record);
    return finish(req, res, prior ? 200 : 201, { ref, ...record });
  });
}

type Payment = { paymentId: string; supplier: string; account: string; minor: number; invoice: string; original?: string; fxHold?: string };
type Batch = { plant: string; currency: string; items: Payment[] };

type Hold = { quote: string; plant: string; supplier: string; accounts: { beneficiary: string; debit: string };
  invoiceMinor: number; debitMinor: number; at: string };
const rateTerms = readFileSync(new URL('../examples/fx-quotes.csv', import.meta.url), 'utf-8').trim().split('\n').slice(1)
  .map(row => row.split(','));

export function bank() {
  const locks = new Map<string, Hold>();
  const fxPayments = new Set<string>();
  const batches = new Map<string, Batch>();
  const payments = new Map<string, { request: Payment; batch: string; status: string; receipt?: string; at?: string; bookedInvoiceMinor?: number; bookedDebitMinor?: number; debitCurrency?: string }>();
  return createServer(async (req, res) => {
    const fxPath = /^\/v2\/fx-holds\/([A-Za-z0-9-]+)$/.exec(req.url ?? '');
    if (fxPath) {
      const ref = fxPath[1]!;
      const existing = locks.get(ref);
      if (req.method === 'GET') return respond(res, existing ? 200 : 404, existing);
      if (req.method !== 'POST') return respond(res, 405, null);
      try {
        const value: Hold = JSON.parse(await read(req));
        if (existing) return finish(req, res, JSON.stringify(existing) === JSON.stringify(value) ? 200 : 409, existing);
        const term = rateTerms.find(row => row[0] === value.quote);
        if (!term) return respond(res, 422, null);
        const plant = term[1]!;
        const supplier = term[2]!;
        const beneficiary = term[5]!;
        const debit = term[6]!;
        const from = term[7]!;
        const until = term[8]!;
        const cap = term[9]!;
        const num = term[10]!;
        const den = term[11]!;
        const rateDebit = Math.round(value.invoiceMinor * Number(num) / Number(den));
        const reserved = [...locks.values()].filter(lock => lock.quote === value.quote).reduce((n, lock) => n + lock.invoiceMinor, 0);
        if (value.plant !== plant || value.supplier !== supplier || value.accounts?.beneficiary !== beneficiary ||
            value.accounts?.debit !== debit || !(Date.parse(value.at) >= Date.parse(from) && Date.parse(value.at) < Date.parse(until)) ||
            !Number.isSafeInteger(value.invoiceMinor) || value.invoiceMinor < 1 ||
            value.invoiceMinor + reserved > Number(cap) || value.debitMinor !== rateDebit) return respond(res, 422, null);
        locks.set(ref, value);
        return finish(req, res, 201, value);
      } catch {
        return respond(res, 400, null);
      }
    }
    const pathMatch = /^\/(v2\/batches|v2\/payments|lab\/settlement)\/([A-Za-z0-9-]+)$/.exec(req.url ?? '');
    if (!pathMatch) return respond(res, 404, null);
    const area = pathMatch[1]!;
    const ref = pathMatch[2]!;
    const payment = payments.get(ref);
    const batched = batches.get(ref);
    if (req.method === 'GET') {
      const record = area === 'v2/batches' ? batched : payment;
      return respond(res, record ? 200 : 404, record);
    }
    if (req.method === 'DELETE' && area === 'v2/batches') return respond(res, batched ? 409 : 404, null);
    if (req.method !== 'POST') return respond(res, 405, null);
    try {
      const value = JSON.parse(await read(req));
      if (area === 'lab/settlement') {
        if (!payment) return respond(res, 404, null);
        if (!['BOOKED','FAILED'].includes(value.status) || !value.receipt || !value.at) return respond(res, 422, null);
        if (payment.status !== 'PENDING') return respond(res, 409, null);
        const fx = payment.request.fxHold ? locks.get(payment.request.fxHold) : undefined;
        const term = fx ? rateTerms.find(row => row[0] === fx.quote) : undefined;
        if (fx && value.status === 'BOOKED' &&
            (!Number.isSafeInteger(value.bookedInvoiceMinor) || !Number.isSafeInteger(value.bookedDebitMinor) ||
              value.bookedInvoiceMinor < 0 || value.bookedDebitMinor < 0)) return respond(res, 422, null);
        const booked = fx && value.status === 'BOOKED' ? {
          bookedInvoiceMinor: value.bookedInvoiceMinor, bookedDebitMinor: value.bookedDebitMinor, debitCurrency: term?.[4],
        } : {};
        payments.set(ref, { ...payment, ...booked, status: value.status, receipt: value.receipt, at: value.at });
        return respond(res, 201, payments.get(ref));
      }
      if (area !== 'v2/batches') return respond(res, 405, null);
      if (batched) return finish(req, res, JSON.stringify(batched) === JSON.stringify(value) ? 200 : 409, batched);
      const items: Payment[] = value.items;
      if (!['BRI','GHE'].includes(value.plant) || value.currency !== 'EUR' || !Array.isArray(items) || !items.length ||
          new Set(items.map(item => item.paymentId)).size !== items.length ||
          items.some(item => !item.paymentId || !item.supplier || !item.account || !item.invoice ||
          !Number.isSafeInteger(item.minor) || !item.minor || payments.has(item.paymentId) ||
          (item.fxHold && (fxPayments.has(item.fxHold) || !locks.has(item.fxHold) ||
            locks.get(item.fxHold)?.invoiceMinor !== item.minor || locks.get(item.fxHold)?.plant !== value.plant ||
            locks.get(item.fxHold)?.supplier !== item.supplier || locks.get(item.fxHold)?.accounts.beneficiary !== item.account)) ||
          (item.minor < 0 && payments.get(item.original ?? '')?.status !== 'BOOKED'))) return respond(res, 422, null);
      const fxIds = items.flatMap(item => item.fxHold ? [item.fxHold] : []);
      if (new Set(fxIds).size !== fxIds.length) return respond(res, 422, null);
      for (const id of fxIds) fxPayments.add(id);
      batches.set(ref, value);
      for (const request of items) payments.set(request.paymentId, { request, batch: ref, status: 'PENDING' });
      return finish(req, res, 201, { ref, ...value });
    } catch {
      return respond(res, 400, null);
    }
  });
}
