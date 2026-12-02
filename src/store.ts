import type {
  BundleLine,
  DespatchRecord,
  EventRecord,
  FxHold,
  FxQuote,
  Framework,
  GateEvent,
  InvoiceDoc,
  OrderResponseRecord,
  OrderState,
  PayableEntry,
  PaymentBatch,
  PaymentStatus,
  PeriodEvidence,
  PrepaymentLedger,
  ReceiptClaim,
  SerialPart,
  VerifiedAccount,
} from './types.ts';
import type { RescheduleRecord } from './warehouse.ts';

/**
 * 进程内状态库。来件保留在本次中枢进程中（与 lab 对端一致），
 * 所有事实以独立凭据登记，订单版本、受理单、准交付数量与各厂承诺之间保留显式引用。
 */
export class Store {
  framework?: Framework;
  accounts: VerifiedAccount[] = [];
  fxQuotes: FxQuote[] = [];

  orders = new Map<string, OrderState>();
  orderResponses = new Map<string, OrderResponseRecord>();
  despatches = new Map<string, DespatchRecord>();
  /** 运输单按 订单+托盘+行 索引，仓库签收独立成立 */
  despatchesByShipment = new Map<string, DespatchRecord>();

  gateEvents: GateEvent[] = [];
  claims: ReceiptClaim[] = [];
  /** 接收凭据剩余可被发票占用的 PCE 数量 */
  claimAvailable = new Map<string, number>();
  reschedules: RescheduleRecord[] = [];

  invoices = new Map<string, InvoiceDoc>();
  payables: PayableEntry[] = [];
  prepayment?: PrepaymentLedger;

  batches = new Map<string, PaymentBatch>();
  payments = new Map<string, PaymentStatus>();
  fxHolds = new Map<string, FxHold>();

  serials = new Map<string, SerialPart>();
  bundles = new Map<string, BundleLine>();

  periods = new Map<string, PeriodEvidence>();
  events: EventRecord[] = [];

  log(kind: string, ref: string, detail: unknown, at = new Date().toISOString()): void {
    this.events.push({ at, kind, ref, detail });
  }

  /** 框架合同买方端点 -> 厂别 */
  plantOfBuyer(endpoint: string): string | undefined {
    return this.framework?.buyers[endpoint]?.plant;
  }

  order(docId: string): OrderState | undefined {
    return this.orders.get(docId);
  }

  claim(id: string): ReceiptClaim | undefined {
    return this.claims.find(c => c.id === id);
  }

  /** 插入或更新接收凭据，并维护可占用余量（已被发票占用的部分在发票域对账） */
  /** 插入或更新接收凭据，并维护可占用余量（已被发票占用的部分在发票域对账） */
  upsertClaim(claim: ReceiptClaim, keep: Set<string>): void {
    keep.add(claim.id);
    const idx = this.claims.findIndex(c => c.id === claim.id);
    if (idx >= 0) {
      const prior = this.claims[idx]!;
      // 已占用量独立保留，重建数量时不丢失；可用量 = 新数量 - 已占用
      claim.occupiedPce = prior.occupiedPce;
      this.claims[idx] = claim;
    } else {
      claim.occupiedPce = claim.occupiedPce ?? 0;
      this.claims.push(claim);
    }
    this.claimAvailable.set(claim.id, Math.max(0, claim.qtyPce - claim.occupiedPce));
  }

  /** 发票行占用/释放凭据数量 */
  occupyClaim(claimId: string, pce: number): void {
    const claim = this.claims.find(c => c.id === claimId);
    if (!claim) throw new Error(`接收凭据 ${claimId} 不存在`);
    claim.occupiedPce += pce;
    this.claimAvailable.set(claimId, Math.max(0, claim.qtyPce - claim.occupiedPce));
  }

  releaseClaim(claimId: string, pce: number): void {
    const claim = this.claims.find(c => c.id === claimId);
    if (!claim) throw new Error(`接收凭据 ${claimId} 不存在`);
    claim.occupiedPce = Math.max(0, claim.occupiedPce - pce);
    this.claimAvailable.set(claimId, Math.max(0, claim.qtyPce - claim.occupiedPce));
  }

  invoice(id: string): InvoiceDoc | undefined {
    return this.invoices.get(id);
  }

  /** 同一供应方账户是否经合同组织申请并由当地应付复核，且在指定日期有效 */
  verifiedAccount(supplier: string, currency: string, plant: string, at: string): VerifiedAccount | undefined {
    return this.accounts.find(
      a =>
        a.supplier === supplier &&
        a.currency === currency &&
        a.plant === plant &&
        a.validFrom <= at.slice(0, 10),
    );
  }

  availablePrepayment(supplier: string, currency: string, plant: string): number {
    const ledger = this.prepayment;
    if (!ledger || ledger.supplier !== supplier || ledger.currency !== currency || ledger.plant !== plant) return 0;
    const reversedUsages = ledger.usages.filter(u => u.reversed).reduce((n, u) => n + u.minor, 0);
    const liveUsages = ledger.usages.filter(u => !u.reversed).reduce((n, u) => n + u.minor, 0);
    void reversedUsages;
    return ledger.totalMinor - liveUsages;
  }

  /** 清空全部进程内事实（测试隔离用） */
  reset(): void {
    this.framework = undefined;
    this.accounts = [];
    this.fxQuotes = [];
    this.orders.clear();
    this.orderResponses.clear();
    this.despatches.clear();
    this.despatchesByShipment.clear();
    this.gateEvents = [];
    this.claims = [];
    this.claimAvailable.clear();
    this.reschedules = [];
    this.invoices.clear();
    this.payables = [];
    this.prepayment = undefined;
    this.batches.clear();
    this.payments.clear();
    this.fxHolds.clear();
    this.serials.clear();
    this.bundles.clear();
    this.periods.clear();
    this.events = [];
  }
}

export const store = new Store();
