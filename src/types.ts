/**
 * 采购中枢领域类型。所有跨实体（采购中心、两家工厂、供应商、资金端）的
 * 可查关系都以显式引用字段保留，禁止用隐式的“最新订单”推导事实。
 */

export type PlantCode = 'BRI' | 'GHE';

export type Endpoint = string;

export type FrameworkItem = {
  model: string;
  unit: 'PCE' | 'CT';
  unitsPerCarton: number;
  price: string;
  revisedPrice: string;
  vat: 'S' | 'Z';
  rate: number;
};

export type Framework = {
  contract: string;
  issueDate: string;
  buyers: Record<Endpoint, { plant: PlantCode; currency: string; budgetMinor: number }>;
  supplier: Endpoint;
  items: Record<string, FrameworkItem>;
  credit: { supplier: Endpoint; currency: string; account: string; reference: string; minor: number };
};

export type VerifiedAccount = {
  supplier: Endpoint;
  currency: string;
  account: string;
  plant: PlantCode;
  validFrom: string;
  verifiedBy: string;
};

export type FxQuote = {
  id: string;
  plant: PlantCode;
  supplier: Endpoint;
  invoiced: string;
  debit: string;
  beneficiary: string;
  debitAccount: string;
  from: string;
  until: string;
  invoiceCap: number;
  rateNum: number;
  rateDen: number;
};

/** 订单行的一个版本：订单版本号、数量、单价与该版本的供应商受理结果 */
export type LineVersion = {
  version: number;
  docId: string;
  docKind: 'Order' | 'OrderChange';
  issueDate: string;
  qty: number;
  unitCode: string;
  price: string;
  /** 供方对该版本的受理：未答复 / 全收 / 部分确认 / 要求更改 / 拒绝 */
  responseCode: 'PENDING' | 'AB' | 'CA' | 'RE';
  responseDocId?: string;
  responseQty?: number;
  responsePrice?: string;
  responseAt?: string;
};

export type OrderLine = {
  lineId: string;
  item: string;
  versions: LineVersion[];
};

/** 供应商对整单/更改的受理单 */
export type OrderResponseRecord = {
  docId: string;
  issueDate: string;
  responseCode: 'AB' | 'CA' | 'RE';
  orderId: string;
  supplier: Endpoint;
  buyer: Endpoint;
  lines: { lineId: string; qty: number; unitCode: string; price: string; code: 'AB' | 'CA' | 'RE' }[];
  raw: string;
  receivedAt: string;
  /** 经由供方转交端接收时的不可更改接收参考 */
  dispatchRef?: string;
};

export type OrderState = {
  orderId: string;
  contract: string;
  buyer: Endpoint;
  plant: PlantCode;
  supplier: Endpoint;
  currency: string;
  lines: OrderLine[];
  status: 'open' | 'cancelled' | 'completed';
  cancelDocId?: string;
  cancelNote?: string;
  /** 供方对取消单是否受理 */
  cancelAcknowledged: boolean;
  changePending?: { docId: string; version: number; at: string };
  /** 本厂在该订单上已占用的框架额度（含税最小单位） */
  committedMinor: number;
  /** 收到的全部来件文档 ID（按接收顺序） */
  documentIds: string[];
};

/** 已可发货凭据（DespatchAdvice），独立引用订单行与托盘 */
export type DespatchRecord = {
  docId: string;
  issueDate: string;
  orderId: string;
  supplier: Endpoint;
  buyer: Endpoint;
  shipmentId: string;
  lines: { lineId: string; item: string; qty: number; unitCode: string }[];
  receivedAt: string;
};

/** 仓库来件事件（gate.csv 一行），每条由仓库+本地序号唯一定位 */
export type GateEvent = {
  warehouse: PlantCode;
  seq: number;
  operation: 'ARRIVED' | 'ACCEPT' | 'REJECT' | 'ISSUE' | 'CORRECT' | 'TRANSFER_OUT' | 'TRANSFER_IN';
  orderId: string;
  lineId: string;
  pallet: string;
  item: string;
  qty: number;
  unit: 'PCE' | 'CT';
  at: string;
  supersedes?: number;
  transfer?: string;
};

/** 可核对的实物接收凭据（应付只能指向它，不能指向运输单本身） */
export type ReceiptClaim = {
  id: string;
  plant: PlantCode;
  orderId: string;
  lineId: string;
  item: string;
  pallet: string;
  /** 取得方式：本厂签收 / 跨厂移交签收 / 订正后的净签收 */
  kind: 'accept' | 'transfer-in' | 'correction';
  qtyPce: number;
  /** 签收当时有效的接受价格（已入库签收不得反向套当前采购价） */
  priceAtAccept: string;
  at: string;
  /** 跨厂移交编号，两段齐备才形成接收厂的凭据 */
  transferId?: string;
  sourcePlant?: PlantCode;
  /** 被后续 CORRECT/质检撤销时置位，原凭据保留但不再产生应付权 */
  revoked: boolean;
  revokedBy?: string;
  /** 已被发票行占用的 PCE 数量（独立于可用量维护，重建不重置） */
  occupiedPce: number;
};

export type AllocationReason = 'TRANSPORT' | 'PRICE' | 'TAX' | 'CORRECTION';

export type InvoiceLine = {
  lineId: string;
  item: string;
  qty: number;
  unitCode: string;
  price: string;
  netMinor: number;
  vat: 'S' | 'Z';
  rate: number;
  taxMinor: number;
  orderLineId?: string;
  /** 发票级折扣/加成按税种税率分组分摊到本行的净额部分（负为折扣） */
  allocatedAllowanceMinor: number;
};

export type LineAllocation = {
  lineId: string;
  /** 已独立满足、可批准的数量 */
  approvedQty: number;
  approvedNetMinor: number;
  approvedTaxMinor: number;
  /** 待核实数量及原因（票面与实物争议各自独立挂账） */
  pendingQty: number;
  pendingReasons: { reason: AllocationReason; detail: string; qty: number }[];
  /** 占用的接收凭据及数量；同一凭据不得被多张票重复占用 */
  claimUsage: { claimId: string; plant: PlantCode; qtyPce: number }[];
};

export type InvoiceDoc = {
  docId: string;
  kind: 'Invoice' | 'CreditNote';
  issueDate: string;
  typeCode: string;
  currency: string;
  supplier: Endpoint;
  buyer: Endpoint;
  plant: PlantCode;
  orderId?: string;
  contract?: string;
  originalInvoiceId?: string;
  lines: InvoiceLine[];
  /** 发票级折扣/加成（按税种税率分组参与分摊） */
  documentAllowances: { amountMinor: number; vat: 'S' | 'Z'; rate: number; reason?: string }[];
  lineExtensionMinor: number;
  allowanceTotalMinor: number;
  taxExclusiveMinor: number;
  taxMinor: number;
  taxInclusiveMinor: number;
  payableMinor: number;
  prepaymentMinor: number;
  /** 票面数学/税额/货币是否自洽（只是基本条件，不代表货已收） */
  mathOk: boolean;
  mathErrors: string[];
  status: 'RECEIVED' | 'IN_PROCESS' | 'UNDER_QUERY' | 'ACCEPTED' | 'REJECTED' | 'PAYMENT_STARTED' | 'PAID';
  allocations: LineAllocation[];
  /** 整票无法先付的阻断原因（如发票级折扣尚无可核对分摊） */
  blockers: { reason: AllocationReason; detail: string }[];
  responses: { docId: string; code: string; at: string; dispatchRef?: string }[];
  receivedAt: string;
};

/** 已无条件批准、可进入付款流程的净额项（按厂/供应商/账户/币种独立成立） */
export type PayableEntry = {
  id: string;
  plant: PlantCode;
  supplier: Endpoint;
  currency: string;
  account: string;
  invoiceId: string;
  lineId: string;
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  createdAt: string;
  /** 预付款抵扣占用（待款不能算成已扣除） */
  prepaymentUsedMinor: number;
  remainingMinor: number;
  settled: boolean;
};

export type PaymentItem = {
  paymentId: string;
  supplier: Endpoint;
  account: string;
  minor: number;
  invoice: string;
  original?: string;
  fxHold?: string;
};

export type PaymentBatch = {
  batch: string;
  plant: PlantCode;
  currency: string;
  items: PaymentItem[];
  status: 'BUILT' | 'SUBMITTED' | 'ACCEPTED' | 'WITHDRAWN' | 'SUBMIT_FAILED';
  submittedAt?: string;
  bankReceipt?: unknown;
};

export type PaymentStatus = {
  paymentId: string;
  batch: string;
  status: 'PENDING' | 'BOOKED' | 'FAILED';
  receipt?: string;
  at?: string;
  bookedInvoiceMinor?: number;
  bookedDebitMinor?: number;
  debitCurrency?: string;
  request: PaymentItem;
};

/** 预付款（合成合同 ADV-17）占用台账：分笔抵扣，撤销批准不冒充资金释放 */
export type PrepaymentLedger = {
  reference: string;
  supplier: Endpoint;
  currency: string;
  account: string;
  plant: PlantCode;
  totalMinor: number;
  usedMinor: number;
  usages: { payableId: string; invoiceId: string; minor: number; at: string; reversed: boolean }[];
};

export type FxHold = {
  ref: string;
  quote: string;
  plant: PlantCode;
  supplier: Endpoint;
  accounts: { beneficiary: string; debit: string };
  invoiceMinor: number;
  debitMinor: number;
  at: string;
  locked: boolean;
  paymentId?: string;
};

export type SerialPart = {
  serial: string;
  model: string;
  bundle?: string;
  custodian: PlantCode | 'supplier';
  scope: 'sealed-consignment' | 'line-use' | 'open-inspection' | 'installed';
  history: { at: string; event: string; plant: PlantCode | 'supplier'; detail?: string }[];
  /** 已投产原件标记：不得用后来同名件冒充归还 */
  consumedInProduction: boolean;
};

export type BundleLine = {
  bundle: string;
  purchase: string;
  components: { model: string; count: number }[];
  releasePercent: number;
  acceptanceRetentionPercent: number;
  installationSite: PlantCode;
  status: 'AWAITING' | 'PARTIAL' | 'ACCEPTED';
  inspectedSerials: string[];
  /** 验收留款，放款/退回留在当时承担义务的工厂与来源发票 */
  retention: { plant: PlantCode; invoiceId?: string; minor?: number; released: boolean }[];
};

export type PeriodEvidence = {
  period: string;
  closedAt: string;
  paid: { paymentId: string; plant: PlantCode; invoice: string; grossMinor: number; currency: string }[];
  open: { invoiceId: string; plant: PlantCode; grossMinor: number; currency: string }[];
};

export type EventRecord = {
  at: string;
  kind: string;
  ref: string;
  detail: unknown;
};
