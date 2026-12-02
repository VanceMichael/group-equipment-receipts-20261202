import { supplier, bank } from './peers.ts';
import { hubServer } from '../src/server.ts';
import { loadAccounts, loadFramework, loadFxQuotes } from '../src/reference.ts';
import { loadAssembly } from '../src/assembly.ts';

const supplierPort = Number(process.env.SUPPLIER_PORT || 9091);
const bankPort = Number(process.env.BANK_PORT || 9092);
const hubPort = Number(process.env.HUB_PORT || 9090);

// 中枢在启动时装载框架合同、已核账户、换汇报价与组套资料
const examples = new URL('../examples/', import.meta.url);
loadFramework(new URL('framework.json', examples).pathname);
loadAccounts(new URL('accounts.csv', examples).pathname);
loadFxQuotes(new URL('fx-quotes.csv', examples).pathname);
loadAssembly(new URL('assembly.json', examples).pathname, new Date().toISOString());

const supplierBase = `http://127.0.0.1:${supplierPort}`;
const bankBase = `http://127.0.0.1:${bankPort}`;

supplier().listen(supplierPort, '127.0.0.1');
bank().listen(bankPort, '127.0.0.1');
hubServer({ supplierBase, bankBase }).listen(hubPort, '127.0.0.1');
console.log(`采购中枢 http://127.0.0.1:${hubPort}；供方转交端 ${supplierBase}；资金端 ${bankBase}`);
