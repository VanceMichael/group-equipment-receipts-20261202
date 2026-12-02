import { child, childText, children, endpointId, findFirst, findText, parseUbl, type UblNode } from './xml.ts';
import { store } from './store.ts';
import type {
  DespatchRecord,
  LineVersion,
  OrderLine,
  OrderResponseRecord,
  OrderState,
} from './types.ts';
import { lineNetMinor, taxMinor } from './money.ts';

const ORDER_KINDS = ['Order', 'OrderChange', 'OrderCancellation'] as const;
export type OrderDocKind = (typeof ORDER_KINDS)[number];

export type CommitmentSlice = {
  version: number;
  qty: number;
  price: string;
  /** 该版本是否已取得供方明确受理（未受理的更改不约束在途与已发批次） */
  acknowledged: boolean;
  responseCode: LineVersion['responseCode'];
};

export type LineCommitment = {
  lineId: string;
  item: string;
  /** 供方已明确承认的累计承诺数量 */
  committedQty: number;
  /** 已凭运输单发出的数量（采购台无权自行解除） */
  despatchedQty: number;
  /** 已由仓库独立签收形成接收凭据的数量 */
  receivedQty: number;
  /** 承诺按版本切分，老价只覆盖已经执行/确认的份额 */
  slices: CommitmentSlice[];
};

/** 识别根元素局部名（试点不靠文件名） */
export function rootKind(xml: string): string {
  return parseUbl(xml).local;
}

function partyEndpoint(node: UblNode, partyLocal: string): string {
  const party = findFirst(node, partyLocal);
  if (!party) throw new Error(`UBL 缺少 ${partyLocal}`);
  return endpointId(party);
}

function parseLines(root: UblNode): { lineId: string; item: string; qty: number; unitCode: string; price: string }[] {
  return children(root, 'OrderLine').map(line => {
    const li = child(line, 'LineItem');
    if (!li) throw new Error('OrderLine 缺少 LineItem');
    const qtyNode = child(li, 'Quantity');
    const priceNode = findFirst(li, 'PriceAmount');
    const sellersId = findFirst(li, 'SellersItemIdentification');
    const item = sellersId ? childText(sellersId, 'ID') ?? '' : '';
    return {
      lineId: childText(li, 'ID') ?? '',
      item,
      qty: Number(qtyNode?.text ?? '0'),
      unitCode: qtyNode?.attrs.unitCode ?? 'PCE',
      price: priceNode?.text ?? '0',
    };
  });
}

/** 统一校验：真实框架合同、授权买方、批准供应商与物料，且来件属于该厂授权范围 */
function assertUnderFramework(input: { contract: string; buyer: string; supplier: string; lines: { item: string }[] }): void {
  const fw = store.framework;
  if (!fw) throw new Error('框架合同尚未装载');
  if (input.contract !== fw.contract) throw new Error(`合同 ${input.contract} 不是有效框架合同`);
  if (input.supplier !== fw.supplier) throw new Error('供应商不在框架合同批准范围');
  const buyer = fw.buyers[input.buyer];
  if (!buyer) throw new Error(`买方 ${input.buyer} 无框架授权，不能自动产生收货或应付款`);
  for (const line of input.lines) {
    if (!fw.items[line.item]) throw new Error(`物料 ${line.item} 不在框架合同目录`);
  }
}

function budgetOf(buyer: string): number {
  return store.framework?.buyers[buyer]?.budgetMinor ?? 0;
}

/** 含税承诺金额（用于额度占用），按承诺切片的实际价格汇总 */
export function grossCommitmentMinor(state: OrderState): number {
  let gross = 0;
  for (const line of state.lines) {
    const fw = store.framework?.items[line.item];
    for (const slice of lineCommitment(state, line.lineId).slices) {
      const net = lineNetMinor(slice.price, slice.qty, state.currency);
      gross += net + taxMinor(net, fw?.rate ?? 0);
    }
  }
  return gross;
}

/** 接入 Order / OrderChange（OrderCancellation 走 cancelOrder） */
export function ingestOrder(xml: string, at: string): { state: OrderState; kind: OrderDocKind } {
  const root = parseUbl(xml);
  const kind = root.local as OrderDocKind;
  if (!ORDER_KINDS.includes(kind)) throw new Error(`非订单类报文: ${kind}`);
  if (kind === 'OrderCancellation') throw new Error('取消单请使用 ingestCancellation');

  const docId = childText(root, 'ID') ?? '';
  const issueDate = childText(root, 'IssueDate') ?? at.slice(0, 10);
  const currency = childText(root, 'DocumentCurrencyCode') ?? '';
  const buyer = partyEndpoint(root, 'BuyerCustomerParty');
  const supplier = partyEndpoint(root, 'SellerSupplierParty');
  const parsedLines = parseLines(root);
  const orderRef = kind === 'Order' ? docId : childText(findFirst(root, 'OrderReference') ?? root, 'ID') ?? '';
  // OrderChange 不重述合同，继承原单的框架合同
  const contractNode = findFirst(root, 'Contract');
  const contract = contractNode ? childText(contractNode, 'ID') ?? '' : store.orders.get(orderRef)?.contract ?? '';
  assertUnderFramework({ contract, buyer, supplier, lines: parsedLines });

  const orderId = orderRef;

  if (kind === 'Order') {
    if (store.orders.has(orderId)) throw new Error(`订单 ${orderId} 已存在`);
    if (currency !== store.framework!.buyers[buyer]!.currency) throw new Error('订单币种与工厂合同币种不符');
    const lines: OrderLine[] = parsedLines.map(l => ({
      lineId: l.lineId,
      item: l.item,
      versions: [
        {
          version: 0,
          docId,
          docKind: 'Order',
          issueDate,
          qty: l.qty,
          unitCode: l.unitCode,
          price: l.price,
          responseCode: 'PENDING',
        },
      ],
    }));
    const state: OrderState = {
      orderId,
      contract,
      buyer,
      plant: store.framework!.buyers[buyer]!.plant,
      supplier,
      currency,
      lines,
      status: 'open',
      cancelAcknowledged: false,
      committedMinor: 0,
      documentIds: [docId],
    };
    store.orders.set(orderId, state);
    store.log('order', orderId, { docId, version: 0, at });
    return { state, kind };
  }

  // OrderChange：携带原单 OrderReference 与更改序列，须等待同版本供方回应
  const state = store.orders.get(orderId);
  if (!state) throw new Error(`更改单引用的原单 ${orderId} 不存在`);
  if (state.buyer !== buyer || state.supplier !== supplier) throw new Error('更改单买卖双方与原单不一致');
  const seq = Number(childText(root, 'SequenceNumberID') ?? 'NaN');
  if (!Number.isInteger(seq) || seq <= 0) throw new Error('OrderChange 缺少有效更改序列');
  const expectedVersion = seq;
  if (state.lines.some(l => l.versions.some(v => v.docId === docId))) throw new Error(`更改单 ${docId} 已接收`);
  if (state.changePending) throw new Error(`订单 ${orderId} 尚有更改单 ${state.changePending.docId} 未取得供方受理`);
  for (const pl of parsedLines) {
    const line = state.lines.find(l => l.lineId === pl.lineId);
    if (!line) throw new Error(`更改单引用了不存在的订单行 ${pl.lineId}`);
    if (line.versions.some(v => v.version >= expectedVersion)) throw new Error('更改序列冲突');
    line.versions.push({
      version: expectedVersion,
      docId,
      docKind: 'OrderChange',
      issueDate,
      qty: pl.qty,
      unitCode: pl.unitCode,
      price: pl.price,
      responseCode: 'PENDING',
    });
  }
  state.changePending = { docId, version: expectedVersion, at };
  state.documentIds.push(docId);
  store.log('order-change', orderId, { docId, version: expectedVersion, at });
  return { state, kind };
}

/** 接入供方 OrderResponse：行结果可全收/部分确认/要求更改/拒绝，只承认明确的行数量与价格 */
export function ingestOrderResponse(xml: string, at: string, dispatchRef?: string): OrderResponseRecord {
  const root = parseUbl(xml);
  if (root.local !== 'OrderResponse') throw new Error('非 OrderResponse 报文');
  const docId = childText(root, 'ID') ?? '';
  if (store.orderResponses.has(docId)) throw new Error(`受理单 ${docId} 已存在`);
  const orderId = childText(findFirst(root, 'OrderReference') ?? root, 'ID') ?? '';
  const state = store.orders.get(orderId);
  if (!state) throw new Error(`受理单引用的订单 ${orderId} 不存在`);
  const supplier = partyEndpoint(root, 'SellerSupplierParty');
  const buyer = partyEndpoint(root, 'BuyerCustomerParty');
  if (supplier !== state.supplier || buyer !== state.buyer) throw new Error('受理单双方与订单不符');
  const headerCode = childText(root, 'OrderResponseCode');
  if (headerCode !== 'AB' && headerCode !== 'CA' && headerCode !== 'RE') {
    throw new Error(`不支持的 OrderResponseCode: ${headerCode ?? '缺失'}`);
  }

  const record: OrderResponseRecord = {
    docId,
    issueDate: childText(root, 'IssueDate') ?? at.slice(0, 10),
    responseCode: headerCode,
    orderId,
    supplier,
    buyer,
    lines: [],
    raw: xml,
    receivedAt: at,
    dispatchRef,
  };

  // 受理单针对的版本：有待确认更改则指向该版本，否则指向原始版本
  const targetVersion = state.changePending?.version ?? 0;
  for (const rl of children(root, 'OrderLine')) {
    const li = child(rl, 'LineItem');
    if (!li) continue;
    const lineId = childText(li, 'ID') ?? '';
    const line = state.lines.find(l => l.lineId === lineId);
    if (!line) throw new Error(`受理单引用了不存在的订单行 ${lineId}`);
    const qtyNode = child(li, 'Quantity');
    const price = findText(li, 'PriceAmount') ?? line.versions[line.versions.length - 1]!.price;
    const qty = Number(qtyNode?.text ?? '0');
    const code: 'AB' | 'CA' | 'RE' = headerCode === 'RE' ? 'RE' : qty === 0 ? 'RE' : headerCode === 'AB' ? 'AB' : 'CA';
    record.lines.push({ lineId, qty, unitCode: qtyNode?.attrs.unitCode ?? 'PCE', price, code });

    const version = line.versions.find(v => v.version === targetVersion) ?? line.versions[line.versions.length - 1]!;
    version.responseCode = code;
    version.responseDocId = docId;
    version.responseQty = qty;
    version.responsePrice = price;
    version.responseAt = at;
  }

  // 全部目标版本行都取得明确受理后，更改单才算落地；在途数量不受影响
  const pendingLines = state.lines.filter(l => l.versions.some(v => v.version === targetVersion && v.responseCode === 'PENDING'));
  if (pendingLines.length === 0 && state.changePending?.version === targetVersion) {
    state.changePending = undefined;
  }
  const nextCommitment = grossCommitmentMinor(state);
  const budget = budgetOf(state.buyer);
  const usedByOthers = [...store.orders.values()]
    .filter(o => o.buyer === state.buyer && o.orderId !== state.orderId)
    .reduce((n, o) => n + o.committedMinor, 0);
  if (nextCommitment + usedByOthers > budget) {
    throw new Error(`工厂 ${state.plant} 批准额度不足：承诺 ${nextCommitment + usedByOthers} > 额度 ${budget}`);
  }
  state.committedMinor = nextCommitment;
  store.orderResponses.set(docId, record);
  store.log('order-response', docId, { orderId, targetVersion, code: headerCode, at });
  return record;
}

/** 接入取消单：只能取消未发送尾量；在途数量不由采购台自己解除 */
export function ingestCancellation(xml: string, at: string): OrderState {
  const root = parseUbl(xml);
  if (root.local !== 'OrderCancellation') throw new Error('非 OrderCancellation 报文');
  const docId = childText(root, 'ID') ?? '';
  const orderId = childText(findFirst(root, 'OrderReference') ?? root, 'ID') ?? '';
  const state = store.orders.get(orderId);
  if (!state) throw new Error(`取消单引用的订单 ${orderId} 不存在`);
  const buyer = partyEndpoint(root, 'BuyerCustomerParty');
  const supplier = partyEndpoint(root, 'SellerSupplierParty');
  if (buyer !== state.buyer || supplier !== state.supplier) throw new Error('取消单双方与原单不符');
  if (state.documentIds.includes(docId)) throw new Error(`取消单 ${docId} 已接收`);

  for (const line of state.lines) {
    // 只要供方已按前一版本发出一批，在途数量就不由采购台自行解除
    const despatched = despatchedQty(state.orderId, line.lineId);
    if (despatched > 0) {
      throw new Error(`订单行 ${line.lineId} 已有 ${despatched} 件在途/交付，采购台不能自行解除该数量`);
    }
  }
  state.status = 'cancelled';
  state.cancelDocId = docId;
  state.cancelNote = childText(root, 'CancellationNote');
  state.cancelAcknowledged = false; // 须等待供方对取消单的受理
  state.documentIds.push(docId);
  store.log('order-cancel', orderId, { docId, at });
  return state;
}

/** 登记 DespatchAdvice：发货凭据独立引用已可发的行，绑定原托盘 */
export function ingestDespatch(xml: string, at: string): DespatchRecord {
  const root = parseUbl(xml);
  if (root.local !== 'DespatchAdvice') throw new Error('非 DespatchAdvice 报文');
  const docId = childText(root, 'ID') ?? '';
  if (store.despatches.has(docId)) throw new Error(`运输单 ${docId} 已存在`);
  const orderId = childText(findFirst(root, 'OrderReference') ?? root, 'ID') ?? '';
  const state = store.orders.get(orderId);
  if (!state) throw new Error(`运输单引用的订单 ${orderId} 不存在`);
  const supplier = partyEndpoint(root, 'DespatchSupplierParty');
  const buyer = partyEndpoint(root, 'DeliveryCustomerParty');
  if (supplier !== state.supplier || buyer !== state.buyer) throw new Error('运输单双方与订单不符');
  const shipmentId = childText(findFirst(root, 'Shipment') ?? root, 'ID') ?? '';

  const record: DespatchRecord = {
    docId,
    issueDate: childText(root, 'IssueDate') ?? at.slice(0, 10),
    orderId,
    supplier,
    buyer,
    shipmentId,
    lines: children(root, 'DespatchLine').map(dl => {
      const qtyNode = child(dl, 'DeliveredQuantity');
      const sellersId = findFirst(dl, 'SellersItemIdentification');
      return {
        lineId: findText(dl, 'LineID') ?? '',
        item: sellersId ? childText(sellersId, 'ID') ?? '' : '',
        qty: Number(qtyNode?.text ?? '0'),
        unitCode: qtyNode?.attrs.unitCode ?? 'PCE',
      };
    }),
    receivedAt: at,
  };
  // 发货不得超过供方已承认的承诺数量
  for (const dl of record.lines) {
    const already = despatchedQty(orderId, dl.lineId);
    const commitment = lineCommitment(state, dl.lineId);
    if (already + dl.qty > commitment.committedQty) {
      throw new Error(`运输单数量 ${already + dl.qty} 超过供方承诺 ${commitment.committedQty}`);
    }
  }
  store.despatches.set(docId, record);
  store.despatchesByShipment.set(`${orderId}:${shipmentId}`, record);
  store.log('despatch', docId, { orderId, shipmentId, at });
  return record;
}

export function despatchedQty(orderId: string, lineId: string): number {
  let qty = 0;
  for (const d of store.despatches.values()) {
    if (d.orderId !== orderId) continue;
    qty += d.lines.filter(l => l.lineId === lineId).reduce((n, l) => n + l.qty, 0);
  }
  return qty;
}

/**
 * 计算一行的承诺切片：
 * - 仅供方明确受理过的版本可约束数量/价格；
 * - 已经发出（在途/已交付）的份额按发货时有效版本保留老价，采购台无权自行解除；
 * - 最新确认数量中尚未执行的份额作为一个独立切片，适用最新确认价；
 * - 未受理更改（PENDING）既不约束在途，也不产生新价份额。
 */
export function lineCommitment(state: OrderState, lineId: string): LineCommitment {
  const line = state.lines.find(l => l.lineId === lineId);
  if (!line) throw new Error(`订单 ${state.orderId} 无行 ${lineId}`);
  const acknowledged = line.versions.filter(v => v.responseCode !== 'PENDING');
  const latest = acknowledged[acknowledged.length - 1];
  const committedQty = latest ? (latest.responseQty ?? latest.qty) : 0;
  const despatched = Math.min(despatchedQty(state.orderId, lineId), committedQty);

  const slices: CommitmentSlice[] = [];
  if (latest) {
    // 已发份额：按发货当时已受理的版本价格逐段切出，在途老价不受后续更改影响
    let cursor = 0;
    for (const version of acknowledged) {
      const versionQty = Math.min(version.responseQty ?? version.qty, committedQty);
      const take = Math.min(versionQty, despatched) - cursor;
      if (take > 0) {
        slices.push({
          version: version.version,
          qty: take,
          price: version.responsePrice ?? version.price,
          acknowledged: true,
          responseCode: version.responseCode,
        });
        cursor += take;
      }
    }
    // 未执行份额：适用最新确认版本的新价
    const openQty = committedQty - despatched;
    if (openQty > 0) {
      slices.push({
        version: latest.version,
        qty: openQty,
        price: latest.responsePrice ?? latest.price,
        acknowledged: true,
        responseCode: latest.responseCode,
      });
    }
  }

  const received = store.claims
    .filter(c => c.orderId === state.orderId && c.lineId === lineId && !c.revoked)
    .reduce((n, c) => n + c.qtyPce, 0);
  return { lineId, item: line.item, committedQty, despatchedQty: despatchedQty(state.orderId, lineId), receivedQty: received, slices };
}

export function orderCommitments(state: OrderState): LineCommitment[] {
  return state.lines.map(l => lineCommitment(state, l.lineId));
}

/** 工厂额度占用视图：已批额度、本单及其他单承诺、剩余可用 */
export function budgetView(buyer: string): { plant: string; budgetMinor: number; usedMinor: number; availableMinor: number } {
  const fw = store.framework;
  if (!fw) throw new Error('框架合同尚未装载');
  const buyerConf = fw.buyers[buyer];
  if (!buyerConf) throw new Error(`买方 ${buyer} 无框架授权`);
  const used = [...store.orders.values()].filter(o => o.buyer === buyer).reduce((n, o) => n + o.committedMinor, 0);
  return { plant: buyerConf.plant, budgetMinor: buyerConf.budgetMinor, usedMinor: used, availableMinor: buyerConf.budgetMinor - used };
}
