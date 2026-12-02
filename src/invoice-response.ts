import { store } from './store.ts';
import { supplierClient } from './peers.ts';
import type { InvoiceDoc } from './types.ts';

/**
 * Peppol InvoiceResponse 状态码（BIS Invoice Response）：
 * IP 已接收处理中、UQ 待核实、AP 正式接受、RE 请求订正/拒绝、PS 付款已启动。
 * 同一消息内不混用业务原因，且指向发生的票据。
 */
export type InvoiceResponseCode = 'IP' | 'UQ' | 'AP' | 'RE' | 'PS';

export function buildInvoiceResponse(input: {
  responseId: string;
  invoice: InvoiceDoc;
  code: InvoiceResponseCode;
  at: string;
  note?: string;
}): string {
  const sender = store.framework!.buyers[input.invoice.buyer]!;
  const noteXml = input.note ? `\n    <cac:Note><cbc:Note>${escapeXml(input.note)}</cbc:Note></cac:Note>` : '';
  return `<?xml version='1.0' encoding='utf-8'?>
<ApplicationResponse xmlns="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:fdc:peppol.eu:poacc:trns:invoice_response:3</cbc:CustomizationID>
  <cbc:ProfileID>urn:fdc:peppol.eu:poacc:bis:invoice_response:3</cbc:ProfileID>
  <cbc:ID>${escapeXml(input.responseId)}</cbc:ID>
  <cbc:IssueDate>${input.at.slice(0, 10)}</cbc:IssueDate>
  <cac:SenderParty>
    <cac:Party>
      <cbc:EndpointID schemeID="0088">${input.invoice.buyer.split(':')[1]}</cbc:EndpointID>
      <cac:PartyName><cbc:Name>${sender.plant}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:SenderParty>
  <cac:ReceiverParty>
    <cac:Party>
      <cbc:EndpointID schemeID="0088">${input.invoice.supplier.split(':')[1]}</cbc:EndpointID>
    </cac:Party>
  </cac:ReceiverParty>${noteXml}
  <cac:DocumentResponse>
    <cac:Response>
      <cbc:ResponseCode>${input.code}</cbc:ResponseCode>
      ${input.note ? `<cbc:Description>${escapeXml(input.note)}</cbc:Description>` : ''}
    </cac:Response>
    <cac:DocumentReference>
      <cbc:ID>${escapeXml(input.invoice.docId)}</cbc:ID>
    </cac:DocumentReference>
  </cac:DocumentResponse>
</ApplicationResponse>`;
}

function escapeXml(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * 经供方转交端送达 InvoiceResponse。
 * 送达回执只证明字节串被接收；业务状态以本中枢登记的 code 与供方后续独立回答为准。
 */
export async function sendInvoiceResponse(input: {
  supplierBase: string;
  invoiceId: string;
  responseId: string;
  code: InvoiceResponseCode;
  at: string;
  note?: string;
  drop?: boolean;
}): Promise<{ xml: string; dispatch: unknown; code: InvoiceResponseCode }> {
  const doc = store.invoices.get(input.invoiceId);
  if (!doc) throw new Error(`票据 ${input.invoiceId} 不存在`);
  const xml = buildInvoiceResponse({ responseId: input.responseId, invoice: doc, code: input.code, at: input.at, note: input.note });
  const result = await supplierClient(input.supplierBase).dispatch(input.responseId, xml, input.responseId, 'ApplicationResponse', input.drop);
  if (result.status < 200 || result.status >= 300) throw new Error(`InvoiceResponse 送达失败（${result.status}）`);
  doc.responses.push({ docId: input.responseId, code: input.code, at: input.at, dispatchRef: input.responseId });
  if (input.code === 'AP') doc.status = 'ACCEPTED';
  else if (input.code === 'PS') doc.status = 'PAYMENT_STARTED';
  else if (input.code === 'RE') doc.status = 'REJECTED';
  else if (input.code === 'UQ') doc.status = 'UNDER_QUERY';
  else if (input.code === 'IP' && doc.status === 'RECEIVED') doc.status = 'IN_PROCESS';
  store.log('invoice-response-sent', input.invoiceId, { responseId: input.responseId, code: input.code });
  return { xml, dispatch: result.body, code: input.code };
}
