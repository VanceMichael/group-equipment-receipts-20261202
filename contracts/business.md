# 工业集团采购互通范围
集团和分厂、供应商、库区、物料、金额、纳税和付款内容均为合成。项目协议沿用 UBL 的独立文件和行引用。采购中心和两家工厂的合同及权限以 `examples/framework.json` 为准；未批准的供应商和地点不能自动产生收货或应付款。
供方流程覆盖 Order、OrderChange、OrderCancellation、OrderResponse、DespatchAdvice；应付覆盖 Invoice、CreditNote、InvoiceResponse。报文按根元素 namespace 与 CustomizationID 标识，成员字段用 UBL CommonBasicComponents-2 和 CommonAggregateComponents-2。原标准语义见 [Post Award](https://docs.peppol.eu/poacc/upgrade-3/) 和 [Billing 3.0](https://docs.peppol.eu/poacc/billing/3.0/bis/)。在试点仅处理本说明列出的金额、税额、货币、数量、日期、行身份、事件引用和意见字段，不要求兼容网络传输层或无限扩展。文件样本使用同一项合成物料，不是外部服务。
采购收件中的订单身份是买方 EndpointID、供应商 EndpointID 和订单 ID。OrderChange 或 OrderCancellation 携带原单 OrderReference 与更改序列，须等待引用相同版本的供方回应；供方行结果可全收、部分确认、要求更改或拒绝。供方认可的明确行数量与价格保留。有新价时只适用于读得到供应商新确认后的未执行份额。发货凭据独立引用已可发的行，跨厂移交另有双方确认。
仓库使用 `examples/gate.csv` 的 UTF-8 来件，字段以第一行定义。每条由仓库与本地序号唯一定位。`unit` 有 PCE 和 CT；对应物料为箱时以合同内批准的单位换算为准。卸货 `ARRIVED`、已核对签收 `ACCEPT`、拒收 `REJECT`、交给生产 `ISSUE` 与签收订正 `CORRECT` 是不同事件。跨厂移交的两段均签收才可完成，发出后尚未被另一厂确认不产生新的收货索赔额度。原厂可以查回它的实物转移，后续有租借和退回时仍按实际的权利方。订单全量、已经送与实际验收三项各自可以低于上一项。合成采购约定允许剩余数量更换交货地点，已入库签收不得反向套当前采购价。

成套订单可在采购后变更拟安装厂址，但终验报告须来自当时实际设施的经办方。附件申报和实物检验引用物料序列号。托管件尚未取得应付权，除非实际接受凭据允许这次用途。安装终验约定的留款比例以原发票相关行和采购条款为准。部分安装查验不解除成套条件；非成套同批实物按其独立文件处理。
