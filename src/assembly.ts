import { readFileSync } from 'node:fs';
import { store } from './store.ts';
import type { BundleLine, PlantCode, SerialPart } from './types.ts';

type AssemblyFile = {
  lines: {
    bundle: string;
    purchase: string;
    components: { model: string; count: number }[];
    releasePercent: number;
    acceptanceRetentionPercent: number;
    installationSite: PlantCode;
  }[];
  receipts: { receipt: string; part: string; serial: string; plant: PlantCode; scope: SerialPart['scope'] }[];
  inspection: { record: string; bundle: string; plant: PlantCode; checkedComponents: string[]; result: 'PARTIAL' | 'ACCEPTED' }[];
};

/** 装载组套定义与分箱到货序列号；序列号随实物，安装地点改厂不改变身份 */
export function loadAssembly(path: string, at: string): { bundles: BundleLine[]; serials: SerialPart[] } {
  const file = JSON.parse(readFileSync(path, 'utf-8')) as AssemblyFile;
  const fw = store.framework;
  if (!fw) throw new Error('框架合同尚未装载');

  for (const line of file.lines) {
    for (const c of line.components) {
      if (!fw.items[c.model]) throw new Error(`组套 ${line.bundle} 组件 ${c.model} 不在框架目录`);
    }
    const bundle: BundleLine = {
      bundle: line.bundle,
      purchase: line.purchase,
      components: line.components,
      releasePercent: line.releasePercent,
      acceptanceRetentionPercent: line.acceptanceRetentionPercent,
      installationSite: line.installationSite,
      status: 'AWAITING',
      inspectedSerials: [],
      retention: [{ plant: line.installationSite, released: false }],
    };
    store.bundles.set(line.bundle, bundle);
  }

  for (const r of file.receipts) {
    if (!fw.items[r.part]) throw new Error(`序列号物料 ${r.part} 不在框架目录`);
    if (store.serials.has(r.serial)) throw new Error(`序列号 ${r.serial} 重复登记`);
    const part: SerialPart = {
      serial: r.serial,
      model: r.part,
      custodian: r.plant,
      scope: r.scope,
      consumedInProduction: r.scope === 'line-use',
      history: [{ at, event: `receipt:${r.receipt}`, plant: r.plant, detail: r.scope }],
    };
    store.serials.set(r.serial, part);
  }

  for (const ins of file.inspection) {
    const bundle = store.bundles.get(ins.bundle);
    if (!bundle) throw new Error(`查验记录 ${ins.record} 引用未知组套 ${ins.bundle}`);
    for (const serial of ins.checkedComponents) {
      const part = store.serials.get(serial);
      if (!part) throw new Error(`查验记录引用未知序列号 ${serial}`);
      if (!bundle.inspectedSerials.includes(serial)) bundle.inspectedSerials.push(serial);
      part.history.push({ at, event: `inspection:${ins.record}`, plant: ins.plant, detail: ins.result });
    }
    bundle.status = ins.result === 'ACCEPTED' ? 'ACCEPTED' : 'PARTIAL';
  }
  store.log('assembly', 'assembly.json', { bundles: [...store.bundles.keys()], serials: store.serials.size });
  return { bundles: [...store.bundles.values()], serials: [...store.serials.values()] };
}

/** 不同法人的轮流保管/返供：序列号随实物走，权利方按实际交接 */
export function transferCustody(input: { serial: string; to: PlantCode | 'supplier'; at: string; detail?: string }): SerialPart {
  const part = store.serials.get(input.serial);
  if (!part) throw new Error(`序列号 ${input.serial} 不存在`);
  if (part.custodian === input.to) throw new Error('序列号已在该方法人处');
  part.history.push({ at: input.at, event: 'custody-transfer', plant: input.to, detail: input.detail });
  part.custodian = input.to;
  store.log('custody', input.serial, { to: input.to, at: input.at });
  return part;
}

/** 部分生产领用：已投产原件登记，不能拿后来同名件冒充归还 */
export function issueToProduction(serial: string, at: string): SerialPart {
  const part = store.serials.get(serial);
  if (!part) throw new Error(`序列号 ${serial} 不存在`);
  if (part.consumedInProduction) throw new Error(`序列号 ${serial} 已投产`);
  part.consumedInProduction = true;
  part.scope = 'line-use';
  part.history.push({ at, event: 'production-issue', plant: part.custodian });
  store.log('production-issue', serial, { at });
  return part;
}

/**
 * 替换件交接：价差与押金只有双方实际交接及财务证据齐备才发生。
 * 返回需要财务确认的差额，不自行产生应付权。
 */
export function replacePart(input: {
  originalSerial: string;
  replacementSerial: string;
  model: string;
  at: string;
  financialEvidence?: { invoiceId: string; priceDiffMinor: number; depositMinor: number };
}): { part: SerialPart; financialPending: boolean } {
  const original = store.serials.get(input.originalSerial);
  if (!original) throw new Error(`原件序列号 ${input.originalSerial} 不存在`);
  if (!original.consumedInProduction) throw new Error('原件尚未投产，不允许以替换件冒充归还流程');
  if (store.serials.has(input.replacementSerial)) throw new Error('替换件序列号已存在，不能与原件混用身份');
  const part: SerialPart = {
    serial: input.replacementSerial,
    model: input.model,
    custodian: original.custodian,
    scope: 'open-inspection',
    consumedInProduction: false,
    history: [
      { at: input.at, event: 'replacement-received', plant: original.custodian, detail: `replaces ${input.originalSerial}` },
    ],
  };
  store.serials.set(input.replacementSerial, part);
  const financialPending = !input.financialEvidence;
  store.log('replacement', input.replacementSerial, { original: input.originalSerial, financialPending, at: input.at });
  return { part, financialPending };
}

/** 安装人员独立核验配组与试收；部分安装查验不解除成套条件 */
export function inspectBundle(bundleId: string, checkedSerials: string[], result: 'PARTIAL' | 'ACCEPTED', at: string, record: string): BundleLine {
  const bundle = store.bundles.get(bundleId);
  if (!bundle) throw new Error(`组套 ${bundleId} 不存在`);
  const required = new Map(bundle.components.map(c => [c.model, c.count]));
  const seen = new Map<string, number>();
  for (const serial of checkedSerials) {
    const part = store.serials.get(serial);
    if (!part) throw new Error(`查验引用未知序列号 ${serial}`);
    if (!bundle.components.some(c => c.model === part.model)) throw new Error(`序列号 ${serial} 不属于组套 ${bundleId}`);
    seen.set(part.model, (seen.get(part.model) ?? 0) + 1);
    if (!bundle.inspectedSerials.includes(serial)) bundle.inspectedSerials.push(serial);
    part.history.push({ at, event: `inspection:${record}`, plant: bundle.installationSite, detail: result });
  }
  for (const [model, count] of required) {
    if ((seen.get(model) ?? 0) > count) throw new Error(`模型 ${model} 查验数量超出组套配置`);
  }
  const complete = [...required].every(([model, count]) => (seen.get(model) ?? 0) === count);
  if (result === 'ACCEPTED' && !complete) throw new Error('配组不齐，不能出具终验接受');
  bundle.status = complete && result === 'ACCEPTED' ? 'ACCEPTED' : 'PARTIAL';
  store.log('bundle-inspection', bundleId, { record, result, complete, at });
  return bundle;
}

/**
 * 验收留款：留款比例以原发票相关行和采购条款为准，
 * 放款/退回留在当时承担该义务的工厂与来源发票。
 */
export function registerRetention(bundleId: string, invoiceId: string, grossMinor: number): BundleLine {
  const bundle = store.bundles.get(bundleId);
  if (!bundle) throw new Error(`组套 ${bundleId} 不存在`);
  const retentionMinor = Math.round((grossMinor * bundle.acceptanceRetentionPercent) / 100);
  const plant = bundle.installationSite;
  const slot = bundle.retention.find(r => r.plant === plant && !r.invoiceId);
  if (!slot) throw new Error(`组套 ${bundleId} 在 ${plant} 没有可登记的留款槽位`);
  slot.invoiceId = invoiceId;
  slot.minor = retentionMinor;
  store.log('retention-registered', bundleId, { plant, invoiceId, retentionMinor });
  return bundle;
}

export function releaseRetention(bundleId: string, at: string): BundleLine {
  const bundle = store.bundles.get(bundleId);
  if (!bundle) throw new Error(`组套 ${bundleId} 不存在`);
  if (bundle.status !== 'ACCEPTED') throw new Error('终验未通过，不能释放验收留款');
  for (const slot of bundle.retention) {
    if (slot.minor === undefined || slot.released) continue;
    slot.released = true;
    store.log('retention-released', bundleId, { plant: slot.plant, invoiceId: slot.invoiceId, minor: slot.minor, at });
  }
  return bundle;
}

/** 验收未齐时占住可交组套；返回被占组套，供付款侧排除 */
export function blockedBundles(): BundleLine[] {
  return [...store.bundles.values()].filter(b => b.status !== 'ACCEPTED');
}
