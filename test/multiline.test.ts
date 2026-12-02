import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { bootstrapReference } from './helpers.ts';
import { store } from '../src/store.ts';
import { ingestOrder, ingestOrderResponse, lineCommitment } from '../src/orders.ts';

const NS = 'xmlns="urn:oasis:names:specification:ubl:schema:xsd:Order-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"';

/** 构造一张含两个物料行的订单（F-5 与 BAS-8） */
function twoLineOrder(): string {
  return `<?xml version='1.0' encoding='utf-8'?>
<Order ${NS}>
  <cbc:CustomizationID>urn:fdc:peppol.eu:poacc:trns:order:3</cbc:CustomizationID>
  <cbc:ID>PO-910</cbc:ID>
  <cbc:IssueDate>2026-11-22</cbc:IssueDate>
  <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
  <cac:Contract><cbc:ID>FW-113</cbc:ID></cac:Contract>
  <cac:BuyerCustomerParty><cac:Party>
    <cbc:EndpointID schemeID="0088">7300010000001</cbc:EndpointID>
    <cac:PartyName><cbc:Name>BRI</cbc:Name></cac:PartyName>
  </cac:Party></cac:BuyerCustomerParty>
  <cac:SellerSupplierParty><cac:Party>
    <cbc:EndpointID schemeID="0088">7390000013118</cbc:EndpointID>
    <cac:PartyName><cbc:Name>Willow</cbc:Name></cac:PartyName>
  </cac:Party></cac:SellerSupplierParty>
  <cac:OrderLine><cac:LineItem>
    <cbc:ID>01</cbc:ID><cbc:Quantity unitCode="PCE">10</cbc:Quantity>
    <cac:Price><cbc:PriceAmount currencyID="EUR">33.75</cbc:PriceAmount><cbc:BaseQuantity unitCode="PCE">1</cbc:BaseQuantity></cac:Price>
    <cac:Item><cac:SellersItemIdentification><cbc:ID>F-5</cbc:ID></cac:SellersItemIdentification></cac:Item>
  </cac:LineItem></cac:OrderLine>
  <cac:OrderLine><cac:LineItem>
    <cbc:ID>02</cbc:ID><cbc:Quantity unitCode="PCE">4</cbc:Quantity>
    <cac:Price><cbc:PriceAmount currencyID="EUR">67.80</cbc:PriceAmount><cbc:BaseQuantity unitCode="PCE">1</cbc:BaseQuantity></cac:Price>
    <cac:Item><cac:SellersItemIdentification><cbc:ID>BAS-8</cbc:ID></cac:SellersItemIdentification></cac:Item>
  </cac:LineItem></cac:OrderLine>
</Order>`;
}

const RESP_NS = 'xmlns="urn:oasis:names:specification:ubl:schema:xsd:OrderResponse-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"';

/** 供方只确认第 1 行，拒绝第 2 行（数量 0、代码 RE） */
function partialResponse(): string {
  return `<?xml version='1.0' encoding='utf-8'?>
<OrderResponse ${RESP_NS}>
  <cbc:CustomizationID>urn:fdc:peppol.eu:poacc:trns:order_response_advanced:3</cbc:CustomizationID>
  <cbc:ID>SUP-R10</cbc:ID><cbc:IssueDate>2026-11-22</cbc:IssueDate>
  <cbc:OrderResponseCode>CA</cbc:OrderResponseCode><cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
  <cac:OrderReference><cbc:ID>PO-910</cbc:ID></cac:OrderReference>
  <cac:SellerSupplierParty><cac:Party><cbc:EndpointID schemeID="0088">7390000013118</cbc:EndpointID></cac:Party></cac:SellerSupplierParty>
  <cac:BuyerCustomerParty><cac:Party><cbc:EndpointID schemeID="0088">7300010000001</cbc:EndpointID></cac:Party></cac:BuyerCustomerParty>
  <cac:OrderLine><cac:LineItem>
    <cbc:ID>01</cbc:ID><cbc:Quantity unitCode="PCE">10</cbc:Quantity>
    <cac:Price><cbc:PriceAmount currencyID="EUR">33.75</cbc:PriceAmount><cbc:BaseQuantity unitCode="PCE">1</cbc:BaseQuantity></cac:Price>
    <cac:Item><cac:SellersItemIdentification><cbc:ID>F-5</cbc:ID></cac:SellersItemIdentification></cac:Item>
  </cac:LineItem></cac:OrderLine>
  <cac:OrderLine><cac:LineItem>
    <cbc:ID>02</cbc:ID><cbc:Quantity unitCode="PCE">0</cbc:Quantity>
    <cac:Price><cbc:PriceAmount currencyID="EUR">67.80</cbc:PriceAmount><cbc:BaseQuantity unitCode="PCE">1</cbc:BaseQuantity></cac:Price>
    <cac:Item><cac:SellersItemIdentification><cbc:ID>BAS-8</cbc:ID></cac:SellersItemIdentification></cac:Item>
  </cac:LineItem></cac:OrderLine>
</OrderResponse>`;
}

beforeEach(() => bootstrapReference());

test('供方可对部分行作决定：第 1 行确认、第 2 行拒绝，承诺分别成立', () => {
  ingestOrder(twoLineOrder(), '2026-11-22T08:00:00Z');
  const record = ingestOrderResponse(partialResponse(), '2026-11-22T09:00:00Z');
  assert.equal(record.lines.find(l => l.lineId === '01')!.code, 'CA');
  assert.equal(record.lines.find(l => l.lineId === '02')!.code, 'RE');

  const state = store.orders.get('PO-910')!;
  const line1 = lineCommitment(state, '01');
  const line2 = lineCommitment(state, '02');
  assert.equal(line1.committedQty, 10);
  assert.equal(line2.committedQty, 0); // 被拒绝的行不产生承诺
  assert.ok(state.committedMinor > 0);
});
