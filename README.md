# 集团采购对接

使用 Node.js 22.18 或以上的 22.x 版本直接运行 TypeScript（原生类型擦除，运行时零第三方依赖）。

- `npm run lab` 启动三个本地对端，默认只监听 127.0.0.1：采购中枢 `9090`、供方转交端 `9091`、资金端 `9092`，可用 `HUB_PORT`、`SUPPLIER_PORT`、`BANK_PORT` 替换。来件保留在本次进程中。
- `npm run demo` 在临时端口跑通一笔完整合成交易并打印各方实效。
- `npm test` 使用动态端口核对收件、付款回执与全部业务规则。
- `npm run typecheck` 做严格 TypeScript 检查。

项目使用合成合同、公司标识和交易。`contracts/` 为业务范围及资金接口，`examples/` 放置 UBL 报文和库区原始来件。无需任何真实采购或金融账号。

## 目录

- `src/xml.ts`：最小 UBL 解析器，按根元素命名空间局部名与 `CustomizationID` 识别报文，不依赖文件名。
- `src/money.ts`：整数最小货币单位、单价多位小数精确乘积、税额与发票级折扣最大余数分摊。
- `src/orders.ts`：订单/更改/取消/受理/运输单，维护订单有效版本、对方受理单、准交付数量与各厂承诺切片。
- `src/warehouse.ts`：仓库事件（ARRIVED/ACCEPT/REJECT/ISSUE/CORRECT/移交）、CT↔PCE 换算、独立接收凭据与跨厂移交。
- `src/invoice.ts`：Invoice/CreditNote 票面数学核验、按接收凭据的行分配、预付款分笔抵扣与争议原因。
- `src/invoice-response.ts`：Peppol InvoiceResponse（ApplicationResponse）构建与供方通道送达。
- `src/assembly.ts`：成套组套、序列号随实物的轮流保管、生产领用、替换件与验收留款。
- `src/payments.ts`：批次受理、逐笔出账/到账、可停止金额、换汇锁定与定向补退。
- `src/period.ts`：UTC 税期结账与采购中心/工厂/供应方三套可见视图。
- `src/peers.ts`：供方与资金端 HTTP 客户端，掉线后先 GET 重查，不盲目重发。
- `src/server.ts`：中枢 HTTP 路由，本地实际接下订单、收货、发票、付款与后续订正来件。

## 关键不变量

1. 订单只在真实框架合同下创建；一家工厂的来件只在其授权与批准额度内办理。
2. 未取得供方受理的更改不约束在途；已发批次按发货时有效版本保留老价，新价只适用未执行份额，在途数量不由采购台自行解除。
3. 运输单只表明送了什么，仓库独立签收才形成哪家取得什么的接收凭据；同一托不会同时计入两家，已完成收货不会在新仓库重复形成应付权。
4. 发票票面数学正确只是基本条件；每行必须落到具体可核对的接收凭据与有效价格，同一凭据/预付款余额不能被多票重复占用。
5. 合成财务合同允许先结已独立满足的部分；待款不算已扣除，撤销批准不冒充资金端释放。
6. 资金端批次受理、逐笔出账与实际到账是不同证据；付款已启动不等于到账，补退使用原笔凭据且不得跨厂跨币抵消。
7. 换汇不是发票订正：报价期限内按标明的供方/账户/币种锁定，原币金额与扣款币双账并列，差额另查。
8. 组套终验前占住可交组套但不阻断无关散件付款；序列号随实物走，验收留款留在当时义务厂与来源发票。

## 中枢主要路由

- `POST /ingest/ubl`：接入 Order/OrderChange/OrderCancellation/OrderResponse/DespatchAdvice/Invoice/CreditNote。
- `POST /ingest/gate`：接入 `gate.csv`（text/csv）或单条仓库事件（application/json）。
- `GET /orders/{id}`、`/orders/{id}/lines/{line}/evidence`、`/receipts/claims`、`/receipts/transfers`。
- `GET/POST /invoices/{id}`、`/invoices/{id}/approve|reverse|pending|allocate|response`。
- `POST /payments/batches`、`/payments/batches/{b}/submit|withdraw`、`/payments/{id}/settle`、`/receipts/claims/{id}/stop`。
- `POST /fx/holds`、`/fx/batches`、`GET /payments/{id}/fx-reconciliation`、`POST /payments/corrections`。
- `GET /bundles`、`/serials`、`/bundles/blocked`，`POST /serials/custody|production-issue|replacement`、`/bundles/inspect|retention`。
- `POST /periods/{YYYY-MM}/close`，`GET /views/center|plants/{plant}|supplier/{endpoint}`、`/events`。
