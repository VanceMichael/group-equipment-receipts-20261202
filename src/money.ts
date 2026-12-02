/**
 * 金额口径（见 contracts/payments.md）：
 * 应付按发票币种使用整数最小货币单位（minor），单价允许两位以上小数。
 * 所有合计、税额、分摊均在整数最小单位上做半进位，杜绝浮点误差。
 */

/** 试点只使用两位小数的欧元等币种；保留按币种扩展的能力 */
const MINOR_DIGITS: Record<string, number> = {
  EUR: 2,
  GBP: 2,
  SGD: 2,
};

export function minorDigits(currency: string): number {
  return MINOR_DIGITS[currency] ?? 2;
}

/** 解析十进制字符串（如 "33.75"、"36.125"），不使用 Number 防止精度丢失 */
export function parseDecimal(raw: string): { whole: bigint; frac: string; neg: boolean } {
  const neg = raw.startsWith('-');
  const body = neg ? raw.slice(1) : raw;
  const dot = body.indexOf('.');
  const whole = BigInt(dot < 0 ? body : body.slice(0, dot) || '0');
  const frac = dot < 0 ? '' : body.slice(dot + 1);
  if (dot >= 0 && !/^\d+$/.test(frac)) throw new Error(`非法十进制金额: ${raw}`);
  return { whole, frac, neg };
}

/** 十进制金额字符串 -> 指定币种的最小货币单位整数（四舍五入到最近，半数远离零） */
export function toMinor(amount: string, currency: string): number {
  const digits = minorDigits(currency);
  const { whole, frac, neg } = parseDecimal(amount);
  const padded = (frac + '0'.repeat(digits)).slice(0, digits);
  const kept = BigInt(padded || '0');
  const rest = frac.slice(digits);
  let value = whole * 10n ** BigInt(digits) + kept;
  if (rest !== '' && rest[0] !== undefined && Number(rest[0]) >= 5) value += 1n;
  const signed = neg && value !== 0n ? -value : value;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error('金额超出安全整数范围');
  }
  return Number(signed);
}

/**
 * 单价 × 数量。单价允许两位以上小数：
 * 把单价按其自身小数位放大成整数，整笔相乘后再折回到该币种最小货币单位，
 * 全程只在最后四舍五入一次。
 */
export function lineNetMinor(unitPrice: string, qty: number, currency: string): number {
  const digits = minorDigits(currency);
  const { whole, frac, neg } = parseDecimal(unitPrice);
  const priceDigits = Math.max(frac.length, digits);
  const fracPadded = (frac + '0'.repeat(priceDigits)).slice(0, priceDigits);
  const priceScaled = whole * 10n ** BigInt(priceDigits) + BigInt(fracPadded || '0');
  const product = priceScaled * BigInt(qty);
  const adjust = 10n ** BigInt(priceDigits - digits);
  let rounded = product / adjust;
  if ((product % adjust) * 2n >= adjust) rounded += 1n;
  const signed = neg && rounded !== 0n ? -rounded : rounded;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error('行净额超出安全整数范围');
  }
  return Number(signed);
}

/** 税额 = 基数 × 税率% ，半进位到最小单位。ratePercent 为百分数值（如 21 表示 21%） */
export function taxMinor(baseMinor: number, ratePercent: number): number {
  const basis = BigInt(Math.abs(baseMinor)) * BigInt(Math.round(ratePercent * 100));
  let tax = basis / 10000n;
  if ((basis % 10000n) * 2n >= 10000n) tax += 1n;
  const signed = baseMinor < 0 ? -tax : tax;
  return Number(signed);
}

/** 最小单位整数 -> 十进制展示字符串（如 73508 -> "735.08"） */
export function formatMinor(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  const neg = minor < 0;
  const abs = Math.abs(minor).toString().padStart(digits + 1, '0');
  const whole = abs.slice(0, abs.length - digits);
  const frac = digits === 0 ? '' : `.${abs.slice(abs.length - digits)}`;
  return `${neg ? '-' : ''}${whole}${frac}`;
}

/**
 * 按参与金额比例把一个待分摊整数（发票级折扣/调整）分到各份额上，
 * 使用最大余数法保证各份额之和与原数完全一致（Billing BIS 货币精度平衡）。
 * 传入正数表示分摊正数，负数同理；权重必须为非负整数。
 */
export function allocateByWeight(totalMinor: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  if (weights.some(w => w < 0)) throw new Error('分摊权重不能为负');
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (weightSum === 0) {
    // 没有可证明的参与金额时，不分摊：调用方负责把受影响票款挂起
    return weights.map(() => 0);
  }
  const sign = totalMinor < 0 ? -1 : 1;
  const total = BigInt(Math.abs(totalMinor));
  const bigWeights = weights.map(w => BigInt(w));
  const exact = bigWeights.map(w => (w * total) / BigInt(weightSum));
  let allocated = exact.reduce((a, b) => a + b, 0n);
  const remainder = total - allocated;
  const order = bigWeights
    .map((w, idx) => ({ idx, rem: (w * total) % BigInt(weightSum) }))
    .sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
  const result = exact.map(v => Number(v));
  for (let k = 0; k < Number(remainder); k += 1) {
    const target = order[k % order.length];
    if (!target) break;
    result[target.idx] = (result[target.idx] ?? 0) + 1;
    allocated += 1n;
  }
  void allocated;
  return result.map(v => v * sign);
}
