import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { test, type TestContext } from 'node:test';
import { bank, supplier } from '../lab/peers.ts';

async function base(t: TestContext, peer: Server) {
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => peer.close());
  const addr = peer.address();
  if (!addr || typeof addr === 'string') throw Error('无法取得端口');
  return 'http://127.0.0.1:' + addr.port;
}
const read = (name: string) => readFileSync(new URL('../examples/' + name, import.meta.url), 'utf-8');

test('供方保存原报文并独立补送答复', async t => {
  const url = await base(t, supplier());
  const headers = { 'X-UBL-Identity': 'PO-904-R1', 'X-UBL-Type': 'OrderChange', 'X-Lab-Drop': '1' };
  await assert.rejects(fetch(url + '/dispatch/R1', { method: 'POST', body: read('change.xml'), headers }));
  const prior = await fetch(url + '/dispatch/R1').then(r => r.json());
  assert.equal(prior.kind, 'OrderChange');
  assert.deepEqual(prior.replies, []);
  const body = read('order-response.xml');
  assert.equal((await fetch(url + '/lab/replies/R1', { method: 'POST', body })).status, 201);
  assert.deepEqual((await fetch(url + '/dispatch/R1').then(r => r.json())).replies, [body]);
});

test('一笔款到账不改变同批另一笔的实效', async t => {
  const url = await base(t, bank());
  const one = { paymentId: 'P1', supplier: '0088:7390000013118', account: 'NO-DEMO-1', minor: 551, invoice: 'INV-57' };
  const body = JSON.stringify({ plant: 'BRI', currency: 'EUR', items: [one, { ...one, paymentId: 'P2' }] });
  const submitted = await fetch(url + '/v2/batches/B1', { method: 'POST', body });
  assert.equal(submitted.status, 201);
  const detail = JSON.stringify({ status: 'BOOKED', receipt: 'EB-31', at: '2026-11-27T12:00:00Z' });
  assert.equal((await fetch(url + '/lab/settlement/P1', { method: 'POST', body: detail })).status, 201);
  assert.equal((await fetch(url + '/v2/payments/P1').then(r => r.json())).status, 'BOOKED');
  assert.equal((await fetch(url + '/v2/payments/P2').then(r => r.json())).status, 'PENDING');
});

test('进口货款报价可锁定，原币余额独立受限', async t => {
  const url = await base(t, bank());
  const hold = {
    quote: 'FX-G1', plant: 'GHE', supplier: '0088:7390000013118',
    accounts: { beneficiary: 'NO-DEMO-2', debit: 'DR-GBP-18' },
    at: '2026-11-25T10:00:00Z', invoiceMinor: 40000, debitMinor: 34120,
  };
  const options = { method: 'POST', body: JSON.stringify(hold), headers: { 'X-Lab-Drop': '1' } };
  await assert.rejects(fetch(url + '/v2/fx-holds/A1', options));
  assert.deepEqual(await fetch(url + '/v2/fx-holds/A1').then(r => r.json()), hold);
  assert.equal((await fetch(url + '/v2/fx-holds/A2', { method: 'POST', body: options.body })).status, 422);
});

test('组套资料引用合同物料及不同厂的实物序列号', () => {
  const byName = (name: string): any => JSON.parse(readFileSync(new URL('../examples/' + name, import.meta.url), 'utf8'));
  const pack = byName('assembly.json');
  const framework = byName('framework.json');
  assert(pack.lines[0].components.every((item: { model: string }) => framework.items[item.model]));
  const serials = new Set(pack.receipts.map((item: { serial: string }) => item.serial));
  assert.equal(serials.size, pack.receipts.length);
  assert(pack.inspection.every((item: { checkedComponents: string[] }) => item.checkedComponents.every((serial: string) => serials.has(serial))));
  assert.equal(new Set(pack.receipts.map((item: { plant: string }) => item.plant)).size, 2);
});
