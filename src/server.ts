import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { parseUbl } from './xml.ts';
import { store } from './store.ts';
import {
  budgetView,
  ingestCancellation,
  ingestDespatch,
  ingestOrder,
  ingestOrderResponse,
  orderCommitments,
} from './orders.ts';
import { ingestGateEvent, loadGateCsv, reschedule, acceptReschedule, transferView, transportEvidence } from './warehouse.ts';
import { allocateInvoice, approveInvoice, explainPending, ingestInvoice, reverseApproval } from './invoice.ts';
import { sendInvoiceResponse } from './invoice-response.ts';
import {
  buildBatch,
  buildFxBatch,
  correctionPayment,
  fxReconciliation,
  lockFx,
  settlePayment,
  stopAnalysis,
  submitBatch,
  syncPayment,
  withdrawBatch,
} from './payments.ts';
import { blockedBundles, inspectBundle, issueToProduction, registerRetention, releaseRetention, replacePart, transferCustody } from './assembly.ts';
import { centerView, closePeriod, plantView, supplierView } from './period.ts';
import type { GateEvent, PlantCode } from './types.ts';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value, null, 2));
};
const fail = (res: ServerResponse, status: number, message: string) => json(res, status, { error: message });

type Ctx = {
  supplierBase?: string;
  bankBase?: string;
};

export function hubServer(ctx: Ctx = {}): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const at = url.searchParams.get('at') ?? new Date().toISOString();
    const path = url.pathname;
    try {
      // ---------- 来件接入 ----------
      if (req.method === 'POST' && path === '/ingest/ubl') {
        const xml = await readBody(req);
        const kind = parseUbl(xml).local;
        switch (kind) {
          case 'Order':
          case 'OrderChange':
            return json(res, 201, ingestOrder(xml, at));
          case 'OrderCancellation':
            return json(res, 201, ingestCancellation(xml, at));
          case 'OrderResponse':
            return json(res, 201, ingestOrderResponse(xml, at));
          case 'DespatchAdvice':
            return json(res, 201, ingestDespatch(xml, at));
          case 'Invoice':
          case 'CreditNote':
            return json(res, 201, ingestInvoice(xml, at));
          default:
            return fail(res, 422, `不支持的 UBL 根元素 ${kind}`);
        }
      }

      if (req.method === 'POST' && path === '/ingest/gate') {
        const body = await readBody(req);
        const contentType = req.headers['content-type'] ?? '';
        if (contentType.includes('json')) {
          const event = JSON.parse(body) as GateEvent;
          return json(res, 201, ingestGateEvent(event, at));
        }
        return json(res, 201, loadGateCsv(body, at));
      }

      // ---------- 订单查询 ----------
      const orderMatch = /^\/orders\/([A-Za-z0-9-]+)$/.exec(path);
      if (req.method === 'GET' && orderMatch) {
        const state = store.orders.get(orderMatch[1]!);
        if (!state) return fail(res, 404, '订单不存在');
        return json(res, 200, { order: state, commitments: orderCommitments(state) });
      }
      if (req.method === 'GET' && path === '/orders') {
        return json(res, 200, [...store.orders.values()]);
      }
      const budgetMatch = /^\/buyers\/([^/]+)\/budget$/.exec(path);
      if (req.method === 'GET' && budgetMatch) return json(res, 200, budgetView(budgetMatch[1]!));

      // ---------- 收货 ----------
      if (req.method === 'GET' && path === '/receipts/claims') return json(res, 200, store.claims);
      if (req.method === 'GET' && path === '/receipts/transfers') return json(res, 200, transferView());
      const evidenceMatch = /^\/orders\/([A-Za-z0-9-]+)\/lines\/([0-9A-Za-z]+)\/evidence$/.exec(path);
      if (req.method === 'GET' && evidenceMatch) {
        return json(res, 200, transportEvidence(evidenceMatch[1]!, evidenceMatch[2]!.padStart(2, '0')));
      }
      if (req.method === 'POST' && path === '/receipts/reschedule') {
        const body = JSON.parse(await readBody(req)) as Parameters<typeof reschedule>[0];
        return json(res, 201, reschedule({ ...body, at }));
      }
      const rescheduleAccept = /^\/receipts\/reschedule\/([A-Za-z0-9-]+)\/(supplier|plant)$/.exec(path);
      if (req.method === 'POST' && rescheduleAccept) {
        return json(res, 200, acceptReschedule(rescheduleAccept[1]!, rescheduleAccept[2] as 'supplier' | 'plant', at));
      }

      // ---------- 发票与回应 ----------
      if (req.method === 'GET' && path === '/invoices') return json(res, 200, [...store.invoices.values()]);
      const invoiceMatch = /^\/invoices\/([A-Za-z0-9-]+)$/.exec(path);
      if (req.method === 'GET' && invoiceMatch) {
        const doc = store.invoices.get(invoiceMatch[1]!);
        if (!doc) return fail(res, 404, '票据不存在');
        return json(res, 200, doc);
      }
      const reallocateMatch = /^\/invoices\/([A-Za-z0-9-]+)\/allocate$/.exec(path);
      if (req.method === 'POST' && reallocateMatch) {
        const doc = store.invoices.get(reallocateMatch[1]!);
        if (!doc) return fail(res, 404, '票据不存在');
        return json(res, 200, allocateInvoice(doc, at));
      }
      const approveMatch = /^\/invoices\/([A-Za-z0-9-]+)\/approve$/.exec(path);
      if (req.method === 'POST' && approveMatch) return json(res, 201, approveInvoice(approveMatch[1]!, at));
      const reverseMatch = /^\/invoices\/([A-Za-z0-9-]+)\/reverse$/.exec(path);
      if (req.method === 'POST' && reverseMatch) {
        reverseApproval(reverseMatch[1]!, at);
        return json(res, 200, store.invoices.get(reverseMatch[1]!));
      }
      const explainMatch = /^\/invoices\/([A-Za-z0-9-]+)\/pending$/.exec(path);
      if (req.method === 'GET' && explainMatch) return json(res, 200, explainPending(explainMatch[1]!));
      const responseMatch = /^\/invoices\/([A-Za-z0-9-]+)\/response$/.exec(path);
      if (req.method === 'POST' && responseMatch) {
        if (!ctx.supplierBase) return fail(res, 503, '未配置供方转交端地址');
        const body = JSON.parse(await readBody(req)) as { responseId: string; code: 'IP' | 'UQ' | 'AP' | 'RE' | 'PS'; note?: string; drop?: boolean };
        return json(res, 201, await sendInvoiceResponse({
          supplierBase: ctx.supplierBase,
          invoiceId: responseMatch[1]!,
          responseId: body.responseId,
          code: body.code,
          note: body.note,
          drop: body.drop,
          at,
        }));
      }

      // ---------- 应付与资金 ----------
      if (req.method === 'GET' && path === '/payables') return json(res, 200, store.payables);
      if (req.method === 'POST' && path === '/payments/batches') {
        const body = JSON.parse(await readBody(req)) as { batch: string; plant: PlantCode; currency: string; payableIds: string[] };
        return json(res, 201, buildBatch(body));
      }
      const batchSubmit = /^\/payments\/batches\/([A-Za-z0-9-]+)\/submit$/.exec(path);
      if (req.method === 'POST' && batchSubmit) {
        if (!ctx.bankBase) return fail(res, 503, '未配置资金端地址');
        const drop = req.headers['x-lab-drop'] === '1';
        return json(res, 200, await submitBatch(ctx.bankBase, batchSubmit[1]!, drop));
      }
      const batchWithdraw = /^\/payments\/batches\/([A-Za-z0-9-]+)\/withdraw$/.exec(path);
      if (req.method === 'POST' && batchWithdraw) return json(res, 200, withdrawBatch(batchWithdraw[1]!));
      if (req.method === 'GET' && path === '/payments/batches') return json(res, 200, [...store.batches.values()]);
      const paymentMatch = /^\/payments\/([A-Za-z0-9-]+)$/.exec(path);
      if (req.method === 'GET' && paymentMatch) {
        const local = store.payments.get(paymentMatch[1]!);
        if (!local) return fail(res, 404, '付款不存在');
        if (!ctx.bankBase) return json(res, 200, local);
        return json(res, 200, await syncPayment(ctx.bankBase, paymentMatch[1]!));
      }
      const settleMatch = /^\/payments\/([A-Za-z0-9-]+)\/settle$/.exec(path);
      if (req.method === 'POST' && settleMatch) {
        if (!ctx.bankBase) return fail(res, 503, '未配置资金端地址');
        const body = JSON.parse(await readBody(req)) as { status: 'BOOKED' | 'FAILED'; receipt: string; at: string; bookedInvoiceMinor?: number; bookedDebitMinor?: number };
        return json(res, 200, await settlePayment(
          ctx.bankBase,
          settleMatch[1]!,
          body.status,
          body.receipt,
          body.at,
          body.bookedInvoiceMinor !== undefined ? { invoice: body.bookedInvoiceMinor, debit: body.bookedDebitMinor ?? 0 } : undefined,
        ));
      }
      const stopMatch = /^\/receipts\/claims\/([A-Za-z0-9-~]+)\/stop$/.exec(path);
      if (req.method === 'GET' && stopMatch) return json(res, 200, stopAnalysis(stopMatch[1]!));

      // ---------- 换汇 ----------
      if (req.method === 'POST' && path === '/fx/holds') {
        if (!ctx.bankBase) return fail(res, 503, '未配置资金端地址');
        const body = JSON.parse(await readBody(req)) as { ref: string; quoteId: string; invoiceMinor: number; drop?: boolean };
        return json(res, 201, await lockFx({ bankBase: ctx.bankBase, ref: body.ref, quoteId: body.quoteId, invoiceMinor: body.invoiceMinor, at, drop: body.drop }));
      }
      if (req.method === 'GET' && path === '/fx/holds') return json(res, 200, [...store.fxHolds.values()]);
      if (req.method === 'POST' && path === '/fx/batches') {
        const body = JSON.parse(await readBody(req)) as { batch: string; holdRef: string; payableId: string };
        return json(res, 201, buildFxBatch(body));
      }
      const fxReconMatch = /^\/payments\/([A-Za-z0-9-]+)\/fx-reconciliation$/.exec(path);
      if (req.method === 'GET' && fxReconMatch) return json(res, 200, fxReconciliation(fxReconMatch[1]!));
      if (req.method === 'POST' && path === '/payments/corrections') {
        const body = JSON.parse(await readBody(req)) as { batch: string; originalPaymentId: string; minor: number; plant: PlantCode };
        return json(res, 201, correctionPayment(body));
      }

      // ---------- 组套与序列号 ----------
      if (req.method === 'GET' && path === '/bundles') return json(res, 200, [...store.bundles.values()]);
      if (req.method === 'GET' && path === '/serials') return json(res, 200, [...store.serials.values()]);
      if (req.method === 'POST' && path === '/serials/custody') {
        const body = JSON.parse(await readBody(req)) as { serial: string; to: PlantCode | 'supplier'; detail?: string };
        return json(res, 200, transferCustody({ ...body, at }));
      }
      if (req.method === 'POST' && path === '/serials/production-issue') {
        const body = JSON.parse(await readBody(req)) as { serial: string };
        return json(res, 200, issueToProduction(body.serial, at));
      }
      if (req.method === 'POST' && path === '/serials/replacement') {
        const body = JSON.parse(await readBody(req)) as Parameters<typeof replacePart>[0];
        return json(res, 201, replacePart({ ...body, at }));
      }
      if (req.method === 'POST' && path === '/bundles/inspect') {
        const body = JSON.parse(await readBody(req)) as { bundle: string; checkedSerials: string[]; result: 'PARTIAL' | 'ACCEPTED'; record: string };
        return json(res, 200, inspectBundle(body.bundle, body.checkedSerials, body.result, at, body.record));
      }
      if (req.method === 'POST' && path === '/bundles/retention') {
        const body = JSON.parse(await readBody(req)) as { bundle: string; invoiceId: string; grossMinor: number };
        return json(res, 200, registerRetention(body.bundle, body.invoiceId, body.grossMinor));
      }
      const retentionMatch = /^\/bundles\/([A-Za-z0-9-]+)\/retention\/release$/.exec(path);
      if (req.method === 'POST' && retentionMatch) return json(res, 200, releaseRetention(retentionMatch[1]!, at));
      if (req.method === 'GET' && path === '/bundles/blocked') return json(res, 200, blockedBundles());

      // ---------- 税期与视图 ----------
      const closeMatch = /^\/periods\/(\d{4}-\d{2})\/close$/.exec(path);
      if (req.method === 'POST' && closeMatch) return json(res, 200, closePeriod(closeMatch[1]!, at));
      if (req.method === 'GET' && /^\/periods\/\d{4}-\d{2}$/.test(path)) {
        const evidence = store.periods.get(path.split('/')[2]!);
        return evidence ? json(res, 200, evidence) : fail(res, 404, '税期未结账');
      }
      const supplierMatch = /^\/views\/supplier\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && supplierMatch) return json(res, 200, supplierView(supplierMatch[1]!));
      const plantMatch = /^\/views\/plants\/(BRI|GHE)$/.exec(path);
      if (req.method === 'GET' && plantMatch) return json(res, 200, plantView(plantMatch[1] as PlantCode));
      if (req.method === 'GET' && path === '/views/center') return json(res, 200, centerView());
      if (req.method === 'GET' && path === '/events') return json(res, 200, store.events);

      return fail(res, 404, `无此路由: ${req.method} ${path}`);
    } catch (error) {
      return fail(res, 400, error instanceof Error ? error.message : String(error));
    }
  });
}
