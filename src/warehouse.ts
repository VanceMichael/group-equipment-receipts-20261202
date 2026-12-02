import { store } from './store.ts';
import { parseCsv } from './reference.ts';
import type { GateEvent, OrderState, PlantCode, ReceiptClaim } from './types.ts';
import { lineCommitment } from './orders.ts';

/** 双方主管对未收余量重新安排厂址或供应商后形成的新可兑现承诺 */
export type RescheduleRecord = {
  id: string;
  orderId: string;
  lineId: string;
  qtyPce: number;
  fromPlant: PlantCode;
  toPlant?: PlantCode;
  toSupplier?: string;
  at: string;
  supplierAccepted: boolean;
  plantAccepted: boolean;
};

const OPERATIONS: GateEvent['operation'][] = [
  'ARRIVED',
  'ACCEPT',
  'REJECT',
  'ISSUE',
  'CORRECT',
  'TRANSFER_OUT',
  'TRANSFER_IN',
];

/** 按合同单位换算把箱（CT）折成件（PCE）；散件、外箱和设备套数绝不直接相加 */
export function toPce(item: string, qty: number, unit: 'PCE' | 'CT'): number {
  if (unit === 'PCE') return qty;
  const def = store.framework?.items[item];
  if (!def) throw new Error(`物料 ${item} 缺少合同单位换算`);
  return qty * def.unitsPerCarton;
}

export function loadGateCsv(text: string, at: string): GateEvent[] {
  const rows = parseCsv(text);
  const events: GateEvent[] = [];
  for (const row of rows) {
    const event: GateEvent = {
      warehouse: (row.warehouse ?? '') as PlantCode,
      seq: Number(row.seq),
      operation: (row.operation ?? '') as GateEvent['operation'],
      orderId: row.po ?? '',
      lineId: (row.poLine ?? '').padStart(2, '0'),
      pallet: row.pallet ?? '',
      item: row.item ?? '',
      qty: Number(row.qty),
      unit: (row.unit ?? 'PCE') as 'PCE' | 'CT',
      at: row.at ?? '',
      supersedes: row.supersedes ? Number(row.supersedes) : undefined,
      transfer: row.transfer || undefined,
    };
    events.push(ingestGateEvent(event, at));
  }
  return events;
}

export function ingestGateEvent(input: GateEvent, _receivedAt: string): GateEvent {
  if (!OPERATIONS.includes(input.operation)) throw new Error(`未知仓库事件 ${input.operation}`);
  if (store.gateEvents.some(e => e.warehouse === input.warehouse && e.seq === input.seq)) {
    throw new Error(`仓库 ${input.warehouse} 序号 ${input.seq} 已存在`);
  }
  const order = store.orders.get(input.orderId);
  if (!order) throw new Error(`仓库事件引用的订单 ${input.orderId} 不存在`);
  const line = order.lines.find(l => l.lineId === input.lineId);
  if (!line) throw new Error(`仓库事件引用的订单行 ${input.lineId} 不存在`);
  if (line.item !== input.item) throw new Error('仓库事件物料与订单行不一致');
  if (!['BRI', 'GHE'].includes(input.warehouse)) throw new Error(`未授权地点 ${input.warehouse}`);
  if (input.unit === 'CT' && store.framework?.items[input.item]?.unit !== 'PCE') {
    throw new Error('合同物料单位不支持该换算');
  }
  store.gateEvents.push(input);
  store.log('gate', `${input.warehouse}-${input.seq}`, { ...input });
  rebuildReceipts(input.orderId, input.lineId);
  return input;
}

type PalletState = {
  arrivedPce: number;
  acceptedPce: number;
  rejectedPce: number;
  issuedPce: number;
  acceptEvents: number[];
};

/**
 * 依据事件日志重建某订单行的全部接收凭据。
 * ARRIVED 只表明送到；ACCEPT/经 CORRECT 订正后的净签收才表明哪家实际取得了什么。
 * 状态按「仓库 + 托盘」分别累计，同一托盘在不同厂的事件不会被错误相加。
 */
export function rebuildReceipts(orderId: string, lineId: string): void {
  const events = store.gateEvents
    .filter(e => e.orderId === orderId && e.lineId === lineId)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq);
  const order = store.orders.get(orderId)!;
  const line = order.lines.find(l => l.lineId === lineId)!;

  /** CORRECT 通过 supersedes 指向被订正的事件序号；被订正的 ACCEPT 不再计入 */
  const superseded = new Set<number>();
  for (const e of events) if (e.operation === 'CORRECT' && e.supersedes) superseded.add(e.supersedes);

  // 按 仓库:托盘 聚合实物状态
  const key = (warehouse: PlantCode, pallet: string) => `${warehouse}:${pallet}`;
  const pallets = new Map<string, { state: PalletState; warehouse: PlantCode; pallet: string; firstAcceptAt?: string }>();
  const stateOf = (warehouse: PlantCode, pallet: string) => {
    const k = key(warehouse, pallet);
    let entry = pallets.get(k);
    if (!entry) {
      entry = {
        warehouse,
        pallet,
        state: { arrivedPce: 0, acceptedPce: 0, rejectedPce: 0, issuedPce: 0, acceptEvents: [] },
      };
      pallets.set(k, entry);
    }
    return entry;
  };

  const transfers = new Map<string, { out?: GateEvent; in?: GateEvent }>();
  for (const e of events) {
    const pce = toPce(e.item, e.qty, e.unit);
    const entry = stateOf(e.warehouse, e.pallet);
    const s = entry.state;
    switch (e.operation) {
      case 'ARRIVED':
        s.arrivedPce += pce;
        break;
      case 'ACCEPT':
        if (!superseded.has(e.seq)) {
          s.acceptedPce += pce;
          s.acceptEvents.push(e.seq);
          entry.firstAcceptAt ??= e.at;
        }
        break;
      case 'CORRECT': {
        // 订正签收：被订正事件已从有效集合剔除，此处把订正后的净数量计入
        if (!e.supersedes) throw new Error(`CORRECT ${e.seq} 缺少 supersedes`);
        const original = events.find(x => x.warehouse === e.warehouse && x.seq === e.supersedes);
        if (!original) throw new Error(`CORRECT ${e.seq} 找不到被订正事件 ${e.supersedes}`);
        s.acceptedPce += pce;
        s.acceptEvents.push(e.seq);
        entry.firstAcceptAt ??= e.at;
        break;
      }
      case 'REJECT':
        s.rejectedPce += pce;
        break;
      case 'ISSUE':
        s.issuedPce += pce;
        break;
      case 'TRANSFER_OUT':
      case 'TRANSFER_IN': {
        const tid = e.transfer ?? `SEQ-${e.seq}`;
        const t = transfers.get(tid) ?? {};
        if (e.operation === 'TRANSFER_OUT') t.out = e;
        else t.in = e;
        transfers.set(tid, t);
        break;
      }
    }
  }

  // 跨厂移交：两段均签收才完成；未配对的一段不产生接收厂新索赔额度
  const completedTransfers: { id: string; out: GateEvent; in: GateEvent; pce: number }[] = [];
  for (const [id, t] of transfers) {
    if (t.out && t.in) {
      const pce = toPce(t.out.item, t.out.qty, t.out.unit);
      if (pce !== toPce(t.in.item, t.in.qty, t.in.unit)) throw new Error(`移交 ${id} 两段数量不一致`);
      completedTransfers.push({ id, out: t.out, in: t.in, pce });
    }
  }
  const movedOutByPlant = new Map<PlantCode, number>();
  for (const t of completedTransfers) {
    movedOutByPlant.set(t.out.warehouse, (movedOutByPlant.get(t.out.warehouse) ?? 0) + t.pce);
  }

  // 重写凭据（稳定 ID 保留，已被发票占用的部分在发票域再对账）
  const existing = new Map(store.claims.filter(c => c.orderId === orderId && c.lineId === lineId).map(c => [c.id, c]));
  const keep = new Set<string>();
  const effectivePriceAt = (at: string): string => effectiveAcceptPrice(order, { lineId }, at);

  // 各厂自身净签收凭据：总签收扣除已完成移交出去的数量
  const plantPallets = new Map<PlantCode, { pallet: string; qtyPce: number; at: string }[]>();
  for (const entry of pallets.values()) {
    const list = plantPallets.get(entry.warehouse) ?? [];
    list.push({ pallet: entry.pallet, qtyPce: entry.state.acceptedPce, at: entry.firstAcceptAt ?? '' });
    plantPallets.set(entry.warehouse, list);
  }
  for (const [plant, palletList] of plantPallets) {
    const grossAccepted = palletList.reduce((n, p) => n + p.qtyPce, 0);
    const movedOut = movedOutByPlant.get(plant) ?? 0;
    const retained = Math.max(0, grossAccepted - movedOut);
    if (grossAccepted === 0) continue;
    const palletIds = palletList.map(p => p.pallet);
    const id = `RC-${plant}-${orderId}-${lineId}-${palletIds.join('~')}`;
    const prior = existing.get(id);
    const at = palletList.map(p => p.at).sort()[0] ?? new Date().toISOString();
    const claim: ReceiptClaim = prior ?? {
      id,
      plant,
      orderId,
      lineId,
      item: line.item,
      pallet: palletIds.join('~'),
      kind: 'accept',
      qtyPce: 0,
      priceAtAccept: effectivePriceAt(at),
      at,
      revoked: false,
      occupiedPce: 0,
    };
    claim.qtyPce = retained;
    store.upsertClaim(claim, keep);
  }

  // 接收厂的移交凭据（只有两段齐备才成立）
  for (const t of completedTransfers) {
    const id = `RC-${t.in.warehouse}-${orderId}-${lineId}-${t.in.pallet}-${t.id}`;
    const source = store.claims.find(c => c.plant === t.out.warehouse && c.orderId === orderId && c.lineId === lineId);
    const prior = existing.get(id);
    const claim: ReceiptClaim = prior ?? {
      id,
      plant: t.in.warehouse,
      orderId,
      lineId,
      item: line.item,
      pallet: t.in.pallet,
      kind: 'transfer-in',
      qtyPce: 0,
      priceAtAccept: source?.priceAtAccept ?? effectivePriceAt(t.in.at),
      at: t.in.at,
      transferId: t.id,
      sourcePlant: t.out.warehouse,
      revoked: false,
      occupiedPce: 0,
    };
    claim.qtyPce = t.pce;
    store.upsertClaim(claim, keep);
  }

  // 已不存在的凭据（全部撤销/移交）标记 revoked 但保留记录，不删除审计轨迹
  for (const old of existing.values()) {
    if (!keep.has(old.id)) {
      old.revoked = true;
      old.revokedBy = old.revokedBy ?? 'rebuild';
      store.claimAvailable.set(old.id, 0);
    }
  }
  store.log('receipts-rebuilt', `${orderId}:${lineId}`, { claims: store.claims.filter(c => c.orderId === orderId && c.lineId === lineId).map(c => ({ id: c.id, qty: c.qtyPce, revoked: c.revoked })) });
}

/**
 * 签收当时有效的接受价格：
 * 只取在签收时刻之前已取得供方受理的版本，按承诺切片顺序覆盖累计接收数量；
 * 未受理更改的新价不得回溯适用（已入库签收不得反向套当前采购价）。
 */
export function effectiveAcceptPrice(
  order: OrderState,
  line: { lineId: string },
  at: string,
): string {
  const commitment = lineCommitment(order, line.lineId);
  const receivedBefore = store.claims
    .filter(c => c.orderId === order.orderId && c.lineId === line.lineId && !c.revoked && c.at <= at)
    .reduce((n, c) => n + c.qtyPce, 0);
  let cursor = 0;
  for (const slice of commitment.slices) {
    cursor += slice.qty;
    if (receivedBefore < cursor) return slice.price;
  }
  const item = order.lines.find(l => l.lineId === line.lineId)?.item;
  return commitment.slices[commitment.slices.length - 1]?.price ?? (item ? store.framework?.items[item]?.price : undefined) ?? '0';
}

/** 移交查询：原厂可查回实物转移，未配对段处于待确认 */
export function transferView(): {
  transferId: string;
  status: 'PENDING' | 'COMPLETED';
  out?: { plant: PlantCode; qtyPce: number; at: string };
  in?: { plant: PlantCode; qtyPce: number; at: string };
}[] {
  const map = new Map<string, { transferId: string; status: 'PENDING' | 'COMPLETED'; out?: { plant: PlantCode; qtyPce: number; at: string }; in?: { plant: PlantCode; qtyPce: number; at: string } }>();
  for (const e of store.gateEvents.filter(x => x.operation === 'TRANSFER_OUT' || x.operation === 'TRANSFER_IN')) {
    const id = e.transfer ?? `SEQ-${e.seq}`;
    const row = map.get(id) ?? { transferId: id, status: 'PENDING' };
    const pce = toPce(e.item, e.qty, e.unit);
    if (e.operation === 'TRANSFER_OUT') row.out = { plant: e.warehouse, qtyPce: pce, at: e.at };
    else row.in = { plant: e.warehouse, qtyPce: pce, at: e.at };
    row.status = row.out && row.in ? 'COMPLETED' : 'PENDING';
    map.set(id, row);
  }
  return [...map.values()];
}

/** 运输证据视图：到货、净签收、拒收、投产、短缺 */
export function transportEvidence(orderId: string, lineId: string): Record<string, unknown> {
  const events = store.gateEvents.filter(e => e.orderId === orderId && e.lineId === lineId);
  const arrived = events.filter(e => e.operation === 'ARRIVED').reduce((n, e) => n + toPce(e.item, e.qty, e.unit), 0);
  const rejected = events.filter(e => e.operation === 'REJECT').reduce((n, e) => n + toPce(e.item, e.qty, e.unit), 0);
  const claims = store.claims.filter(c => c.orderId === orderId && c.lineId === lineId && !c.revoked);
  const accepted = claims.reduce((n, c) => n + c.qtyPce, 0);
  const issued = events.filter(e => e.operation === 'ISSUE').reduce((n, e) => n + toPce(e.item, e.qty, e.unit), 0);
  const commitment = lineCommitment(store.orders.get(orderId)!, lineId);
  return {
    orderId,
    lineId,
    arrivedPce: arrived,
    netAcceptedPce: accepted,
    rejectedPce: rejected,
    issuedToProductionPce: issued,
    committedPce: commitment.committedQty,
    despatchedPce: commitment.despatchedQty,
    shortagePce: Math.max(0, commitment.despatchedQty - accepted - rejected),
    claims: claims.map(c => ({ id: c.id, plant: c.plant, qtyPce: c.qtyPce, price: c.priceAtAccept, transferId: c.transferId })),
  };
}

/**
 * 双方主管对未收余量重新安排厂址或供应商。
 * 只允许处理尚未被任何有效凭据取得的数量，供应方与工厂各自确认后形成新承诺。
 */
export function reschedule(input: {
  orderId: string;
  lineId: string;
  qtyPce: number;
  toPlant?: PlantCode;
  toSupplier?: string;
  at: string;
}): RescheduleRecord {
  const order = store.orders.get(input.orderId);
  if (!order) throw new Error(`订单 ${input.orderId} 不存在`);
  const commitment = lineCommitment(order, input.lineId);
  const received = store.claims.filter(c => c.orderId === input.orderId && c.lineId === input.lineId && !c.revoked).reduce((n, c) => n + c.qtyPce, 0);
  const open = commitment.committedQty - received;
  if (input.qtyPce <= 0 || input.qtyPce > open) throw new Error(`可重新安排的未收余量仅 ${open} 件`);
  if (input.toPlant && !store.framework?.buyers[Object.keys(store.framework.buyers).find(k => store.framework!.buyers[k]!.plant === input.toPlant)!]) {
    throw new Error(`目标厂 ${input.toPlant} 不在框架授权内`);
  }
  const record: RescheduleRecord = {
    id: `RS-${input.orderId}-${input.lineId}-${store.reschedules.length + 1}`,
    orderId: input.orderId,
    lineId: input.lineId,
    qtyPce: input.qtyPce,
    fromPlant: order.plant,
    toPlant: input.toPlant,
    toSupplier: input.toSupplier,
    at: input.at,
    supplierAccepted: false,
    plantAccepted: false,
  };
  store.reschedules.push(record);
  store.log('reschedule', record.id, record);
  return record;
}

export function acceptReschedule(id: string, party: 'supplier' | 'plant', at: string): RescheduleRecord {
  const record = store.reschedules.find(r => r.id === id);
  if (!record) throw new Error(`重新安排 ${id} 不存在`);
  if (party === 'supplier') record.supplierAccepted = true;
  else record.plantAccepted = true;
  store.log('reschedule-accept', id, { party, at });
  return record;
}
