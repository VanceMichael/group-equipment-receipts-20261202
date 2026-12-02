# 集团采购对接
使用 Node.js 22.18 或以上的 22.x 版本直接运行 TypeScript。 `npm run lab` 启动两个本地联调对端，默认只监听 127.0.0.1 的 9091 和 9092，可用 SUPPLIER_PORT 和 BANK_PORT 替换。来件保留在本次对端进程中。 `npm test` 使用动态端口核对收件和付款回执。
项目使用合成合同、公司标识和交易。 `contracts/` 为业务范围及资金接口，`examples/` 放置 UBL 报文和库区原始来件。无需任何真实采购或金融账号。
