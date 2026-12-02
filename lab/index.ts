import { bank, supplier } from './peers.ts';

supplier().listen(Number(process.env.SUPPLIER_PORT || 9091), '127.0.0.1');
bank().listen(Number(process.env.BANK_PORT || 9092), '127.0.0.1');
console.log('采购与资金联调端口已启动');
