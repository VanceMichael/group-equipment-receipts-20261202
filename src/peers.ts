/**
 * 对端窗口客户端（见 contracts/wire.md）。
 * 资金/供方可能在受理时掉线（X-Lab-Drop）：网络错误后必须先 GET 重查，
 * 不能盲目重发；正确的业务状态以对端独立回答为准，发送回执不冒充受理。
 */

export type Json = Record<string, unknown>;

export type HttpResult = { status: number; body: unknown; text: string };

async function request(method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<HttpResult> {
  const res = await fetch(url, { method, body, headers });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, text };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 带掉线重查的 POST：网络失败时用 probe 核对对端是否实际受理，避免重复提交 */
export async function postWithRecheck(input: {
  url: string;
  body: string;
  headers?: Record<string, string>;
  probe: () => Promise<HttpResult | undefined>;
  retries?: number;
}): Promise<HttpResult> {
  const retries = input.retries ?? 2;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await request('POST', input.url, input.body, input.headers);
    } catch (error) {
      lastError = error;
      await sleep(20 * (attempt + 1));
      const found = await input.probe();
      if (found) return { status: found.status, body: found.body, text: found.text };
    }
  }
  throw new Error(`对端 ${input.url} 连续不可达: ${String(lastError)}`);
}

export const getJson = (url: string): Promise<HttpResult> => request('GET', url);

/** 供方转交端：提交完整 XML，X-UBL-Identity 为原文件 ID，X-UBL-Type 为根元素局部名 */
export const supplierClient = (base: string) => ({
  async dispatch(ref: string, xml: string, identity: string, type: string, drop = false): Promise<HttpResult> {
    return postWithRecheck({
      url: `${base}/dispatch/${ref}`,
      body: xml,
      headers: {
        'Content-Type': 'application/xml',
        'X-UBL-Identity': identity,
        'X-UBL-Type': type,
        ...(drop ? { 'X-Lab-Drop': '1' } : {}),
      },
      probe: async () => {
        const r = await getJson(`${base}/dispatch/${ref}`);
        return r.status === 404 ? undefined : r;
      },
    });
  },
  fetchDispatch(ref: string): Promise<HttpResult> {
    return getJson(`${base}/dispatch/${ref}`);
  },
  async postReply(ref: string, xml: string): Promise<HttpResult> {
    return postWithRecheck({
      url: `${base}/lab/replies/${ref}`,
      body: xml,
      headers: { 'Content-Type': 'application/xml' },
      probe: async () => {
        const r = await getJson(`${base}/dispatch/${ref}`);
        if (r.status === 404) return undefined;
        const record = r.body as { replies?: string[] } | null;
        return record?.replies?.includes(xml) ? r : undefined;
      },
    });
  },
});

/** 资金端：批次、逐笔状态、换汇锁定与实验室到账模拟 */
export const bankClient = (base: string) => ({
  async submitBatch(batch: string, payload: Json, drop = false): Promise<HttpResult> {
    return postWithRecheck({
      url: `${base}/v2/batches/${batch}`,
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json', ...(drop ? { 'X-Lab-Drop': '1' } : {}) },
      probe: async () => {
        const r = await getJson(`${base}/v2/batches/${batch}`);
        return r.status === 404 ? undefined : r;
      },
    });
  },
  fetchBatch(batch: string): Promise<HttpResult> {
    return getJson(`${base}/v2/batches/${batch}`);
  },
  fetchPayment(id: string): Promise<HttpResult> {
    return getJson(`${base}/v2/payments/${id}`);
  },
  async lockFx(ref: string, payload: Json, drop = false): Promise<HttpResult> {
    return postWithRecheck({
      url: `${base}/v2/fx-holds/${ref}`,
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json', ...(drop ? { 'X-Lab-Drop': '1' } : {}) },
      probe: async () => {
        const r = await getJson(`${base}/v2/fx-holds/${ref}`);
        return r.status === 404 ? undefined : r;
      },
    });
  },
  fetchFx(ref: string): Promise<HttpResult> {
    return getJson(`${base}/v2/fx-holds/${ref}`);
  },
  async settle(id: string, payload: Json): Promise<HttpResult> {
    return postWithRecheck({
      url: `${base}/lab/settlement/${id}`,
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
      probe: async () => {
        const r = await getJson(`${base}/v2/payments/${id}`);
        if (r.status === 404) return undefined;
        const record = r.body as { status?: string } | null;
        return record && record.status !== 'PENDING' ? r : undefined;
      },
    });
  },
});
