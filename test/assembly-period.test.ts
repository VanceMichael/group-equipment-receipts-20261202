import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { bootstrapReference } from './helpers.ts';
import { store } from '../src/store.ts';
import {
  blockedBundles,
  inspectBundle,
  issueToProduction,
  registerRetention,
  releaseRetention,
  replacePart,
  transferCustody,
} from '../src/assembly.ts';
import { closePeriod, centerView, plantView, supplierView } from '../src/period.ts';

beforeEach(() => bootstrapReference());

test('组套部分签收不取得整套尾款权：终验前处于 PARTIAL 并占住可交组套', () => {
  const bundle = store.bundles.get('SET-84')!;
  // assembly.json 的查验只覆盖 BS-095，配组不齐
  assert.equal(bundle.status, 'PARTIAL');
  assert.deepEqual(blockedBundles().map(b => b.bundle), ['SET-84']);
});

test('序列号随实物在不同法人间轮流保管，安装改厂不改变身份', () => {
  const before = store.serials.get('AR-774')!;
  assert.equal(before.custodian, 'BRI');
  transferCustody({ serial: 'AR-774', to: 'GHE', at: '2026-11-25T08:00:00Z', detail: '安装地点改到 GHE' });
  const after = store.serials.get('AR-774')!;
  assert.equal(after.custodian, 'GHE');
  assert.equal(after.serial, 'AR-774'); // 身份不变
  assert.ok(after.history.some(h => h.event === 'custody-transfer' && h.plant === 'GHE'));
});

test('已投产原件不能拿后来同名件冒充归还；替换件价差待财务证据', () => {
  // BS-095 在 assembly.json 中为 line-use，已投产
  const original = store.serials.get('BS-095')!;
  assert.equal(original.consumedInProduction, true);
  // 没有财务证据时，替换件只登记实物，不产生应付权
  const { part, financialPending } = replacePart({
    originalSerial: 'BS-095',
    replacementSerial: 'BS-200',
    model: 'BAS-8',
    at: '2026-11-26T08:00:00Z',
  });
  assert.equal(financialPending, true);
  assert.equal(part.consumedInProduction, false);
  // 未投产原件不允许走替换流程
  assert.throws(
    () => replacePart({ originalSerial: 'AR-774', replacementSerial: 'AR-900', model: 'ARM-12', at: '2026-11-26T09:00:00Z' }),
    /尚未投产/,
  );
});

test('配组齐备并通过终验才接受，部分查验不解除成套条件', () => {
  // SET-84 需要 ARM-12×1 + BAS-8×2；现有 AR-774、BS-095、BS-109
  const bundle = inspectBundle('SET-84', ['AR-774', 'BS-095', 'BS-109'], 'ACCEPTED', '2026-11-27T10:00:00Z', 'I-210');
  assert.equal(bundle.status, 'ACCEPTED');
  assert.equal(blockedBundles().length, 0);
  // 缺件时不能出具终验接受
  bootstrapReference();
  assert.throws(
    () => inspectBundle('SET-84', ['AR-774'], 'ACCEPTED', '2026-11-27T10:00:00Z', 'I-211'),
    /配组不齐/,
  );
});

test('验收留款按比例留在义务厂与来源发票，终验后才可释放', () => {
  const bundle = registerRetention('SET-84', 'INV-57', 100000);
  const slot = bundle.retention.find(r => r.plant === 'GHE')!;
  assert.equal(slot.minor, 15000); // 15%
  assert.equal(slot.invoiceId, 'INV-57');
  // 终验未齐不能释放
  assert.throws(() => releaseRetention('SET-84', '2026-11-27T10:00:00Z'), /终验未通过/);
  inspectBundle('SET-84', ['AR-774', 'BS-095', 'BS-109'], 'ACCEPTED', '2026-11-27T10:00:00Z', 'I-210');
  const released = releaseRetention('SET-84', '2026-11-28T10:00:00Z');
  assert.equal(released.retention.every(r => r.released), true);
});

test('生产领用登记后不可重复领用', () => {
  issueToProduction('AR-774', '2026-11-25T09:00:00Z');
  assert.equal(store.serials.get('AR-774')!.consumedInProduction, true);
  assert.throws(() => issueToProduction('AR-774', '2026-11-25T10:00:00Z'), /已投产/);
});

test('角色视图只暴露各自可见的实效，采购中心可见两厂额度与全部事件', () => {
  const ghe = plantView('GHE');
  assert.equal(ghe.plant, 'GHE');
  const supplier = supplierView('0088:7390000013118');
  assert.ok(Array.isArray(supplier.orders));
  const center = centerView();
  assert.equal(center.budgets.length, 2);
  assert.ok(center.budgets.every(b => b.availableMinor <= b.budgetMinor));
});

test('税期结账生成已付与未结凭据，重查不会重复计入', () => {
  // 无付款时结账：结构完整且不产生重复
  const evidence = closePeriod('2026-11', '2026-12-01T00:00:00Z');
  assert.equal(evidence.period, '2026-11');
  assert.deepEqual(evidence.paid, []);
  const again = closePeriod('2026-11', '2026-12-01T00:00:00Z');
  assert.equal(again.paid.length, evidence.paid.length);
});
