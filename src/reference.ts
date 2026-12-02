import { readFileSync } from 'node:fs';
import { store } from './store.ts';
import type { Framework, FxQuote, VerifiedAccount } from './types.ts';

/** 极简 CSV（试点文件无引号/转义），首行定义字段 */
export function parseCsv(text: string): Record<string, string>[] {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  const header = (lines.shift() ?? '').split(',');
  return lines.map(line => {
    const cells = line.split(',');
    const row: Record<string, string> = {};
    header.forEach((key, idx) => {
      row[key] = (cells[idx] ?? '').trim();
    });
    return row;
  });
}

export function loadFramework(path: string): Framework {
  const framework = JSON.parse(readFileSync(path, 'utf-8')) as Framework;
  store.framework = framework;
  store.log('framework', framework.contract, { buyers: Object.keys(framework.buyers), items: Object.keys(framework.items) });
  // 合成合同里的预付款余额登记为独立台账，批准发票时才能分笔抵扣
  store.prepayment = {
    reference: framework.credit.reference,
    supplier: framework.credit.supplier,
    currency: framework.credit.currency,
    account: framework.credit.account,
    plant: framework.credit.account as VerifiedAccount['plant'],
    totalMinor: framework.credit.minor,
    usedMinor: 0,
    usages: [],
  };
  return framework;
}

export function loadAccounts(path: string): VerifiedAccount[] {
  const rows = parseCsv(readFileSync(path, 'utf-8'));
  store.accounts = rows.map(r => ({
    supplier: r.supplier ?? '',
    currency: r.currency ?? '',
    account: r.account ?? '',
    plant: r.plant as VerifiedAccount['plant'],
    validFrom: r.validFrom ?? '',
    verifiedBy: r.verifiedBy ?? '',
  }));
  store.log('accounts', 'accounts.csv', { count: store.accounts.length });
  return store.accounts;
}

export function loadFxQuotes(path: string): FxQuote[] {
  const rows = parseCsv(readFileSync(path, 'utf-8'));
  store.fxQuotes = rows.map(r => ({
    id: r.id ?? '',
    plant: r.plant as FxQuote['plant'],
    supplier: r.supplier ?? '',
    invoiced: r.invoiced ?? '',
    debit: r.debit ?? '',
    beneficiary: r.beneficiary ?? '',
    debitAccount: r.debitAccount ?? '',
    from: r.from ?? '',
    until: r.until ?? '',
    invoiceCap: Number(r.invoiceCap),
    rateNum: Number(r.rateNum),
    rateDen: Number(r.rateDen),
  }));
  store.log('fx-quotes', 'fx-quotes.csv', { count: store.fxQuotes.length });
  return store.fxQuotes;
}
