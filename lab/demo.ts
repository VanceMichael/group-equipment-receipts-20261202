/**
 * 可复现的端到端编排演示：在临时端口启动供方转交端、资金端与采购中枢，
 * 用 examples/ 的合成来件跑完同一笔交易，并打印各方可见实效。
 * 运行：npm run demo
 */
import { once } from 'node:events';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { bank, supplier } from './peers.ts';
import { hubServer } from '../src/server.ts';
import { store } from '../src/store.ts';
import { loadAccounts, loadFramework, loadFxQuotes } from '../src/reference.ts';
import { loadAssembly } from '../src/assembly.ts';

const example = (name: string): string => readFileSync(new URL('../examples/' + name, import.meta.url), 'utf-8');
async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无端口');
  return `http://127.0.0.1:${addr.port}`;
}
const call = async (base: string, path: string, body?: string, headers: Record<string, string> = {}) => {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', body, headers });
  const json = JSON.parse((await res.text()) || 'null');
  if (res.status >= 400) throw new Error(`${path} -> ${res.status}: ${JSON.stringify(json)}`);
  return json;
};

const servers: Server[] = [];
async function main(): Promise<void> {
  const examples = new URL('../examples/', import.meta.url);
  loadFramework(new URL('framework.json', examples).pathname);
  loadAccounts(new URL('accounts.csv', examples).pathname);
  loadFxQuotes(new URL('fx-quotes.csv', examples).pathname);
  loadAssembly(new URL('assembly.json', examples).pathname, '2026-11-22T00:00:00Z');

  const supplierServer = supplier();
  const bankServer = bank();
  servers.push(supplierServer, bankServer);
  const supplierBase = await listen(supplierServer);
  const bankBase = await listen(bankServer);
  const hub = hubServer({ supplierBase, bankBase });
  servers.push(hub);
  const hubBase = await listen(hub);

  const line = (title: string) => console.log(`\n=== ${title} ===`);

  line('1. 订单与供方部分受理（47 件，老价 33.75）');
  await call(hubBase, '/ingest/ubl', example('order.xml'));
  await call(hubBase, '/ingest/ubl', example('order-response.xml'));
  console.log('BRI 额度:', (await call(hubBase, '/buyers/0088:7300010000001/budget')));

  line('2. 供方按前一版本发货 24 件，采购台随后改价改量');
  await call(hubBase, '/ingest/ubl', example('despatch.xml'));
  await call(hubBase, '/ingest/ubl', example('change.xml'));
  const r1 = example('order-response.xml')
    .replaceAll('SUP-R0', 'SUP-R1').replace('>CA<', '>AB<').replace('>47<', '>29<').replaceAll('33.75', '36.125');
  await call(hubBase, '/ingest/ubl', r1);
  const commitment = (await call(hubBase, '/orders/PO-904')).commitments[0];
  console.log('承诺切片（在途老价/未执行新价）:', commitment.slices);

  line('3. 仓库独立签收：订正后净 16 件，其中 8 件移交 GHE');
  await call(hubBase, '/ingest/gate', example('gate.csv'), { 'Content-Type': 'text/csv' });
  console.log('运输证据:', await call(hubBase, '/orders/PO-904/lines/01/evidence'));

  line('4. 发票接入：票面数学正确，但仅 BRI 8 件可独立先结');
  const invoice = await call(hubBase, '/ingest/ubl', example('invoice.xml'));
  console.log('分配:', invoice.allocations[0]);

  line('5. 待核实票款解释与 InvoiceResponse（UQ）');
  console.log('挂起原因:', await call(hubBase, '/invoices/INV-57/pending'));
  await call(hubBase, '/invoices/INV-57/response', JSON.stringify({ responseId: 'IRES-57', code: 'UQ', note: '部分数量等待运输证据' }));

  line('6. 批准、预付款抵扣、组批、提交与到账');
  const entries = await call(hubBase, '/invoices/INV-57/approve', '');
  console.log('应付项（预付款 ADV-17 抵扣 3500）:', entries);
  await call(hubBase, '/payments/batches', JSON.stringify({ batch: 'B-DEMO-1', plant: 'BRI', currency: 'EUR', payableIds: [entries[0].id] }));
  const batch = await call(hubBase, '/payments/batches/B-DEMO-1/submit', '');
  const paymentId = batch.items[0].paymentId;
  await call(hubBase, `/payments/${paymentId}/settle`, JSON.stringify({ status: 'BOOKED', receipt: 'EB-DEMO', at: '2026-11-27T12:00:00Z' }));
  console.log('逐笔实效:', await call(hubBase, `/payments/${paymentId}`));

  line('7. 组套留款与角色视图');
  console.log('被占组套（终验未齐）:', (await call(hubBase, '/bundles/blocked')).map((b: { bundle: string }) => b.bundle));
  console.log('供应方可见付款:', (await call(hubBase, '/views/supplier/0088:7390000013118')).payments);

  line('8. 税期结账');
  console.log(await call(hubBase, '/periods/2026-11/close', ''));

  console.log('\n演示完成。');
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const server of servers) server.close();
    void store;
  });
