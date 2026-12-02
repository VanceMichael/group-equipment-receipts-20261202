import { once } from 'node:events';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { store } from '../src/store.ts';
import { loadAccounts, loadFramework, loadFxQuotes } from '../src/reference.ts';
import { loadAssembly } from '../src/assembly.ts';
import { hubServer } from '../src/server.ts';
import { bank, supplier } from '../lab/peers.ts';

export const example = (name: string): string =>
  readFileSync(new URL('../examples/' + name, import.meta.url), 'utf-8');

export function bootstrapReference(): void {
  store.reset();
  loadFramework(new URL('../examples/framework.json', import.meta.url).pathname);
  loadAccounts(new URL('../examples/accounts.csv', import.meta.url).pathname);
  loadFxQuotes(new URL('../examples/fx-quotes.csv', import.meta.url).pathname);
  loadAssembly(new URL('../examples/assembly.json', import.meta.url).pathname, '2026-11-22T00:00:00Z');
}

export async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('无法取得端口');
  return `http://127.0.0.1:${addr.port}`;
}

export type Harness = {
  hub: string;
  supplierBase: string;
  bankBase: string;
  close: () => Promise<void>;
};

/** 启动中枢 + 供方对端 + 资金端，全部动态端口、仅回环 */
export async function startHarness(): Promise<Harness> {
  bootstrapReference();
  const supplierServer = supplier();
  const bankServer = bank();
  const supplierBase = await listen(supplierServer);
  const bankBase = await listen(bankServer);
  const hub = hubServer({ supplierBase, bankBase });
  const hubBase = await listen(hub);
  return {
    hub: hubBase,
    supplierBase,
    bankBase,
    close: async () => {
      await Promise.all([hub.close(), supplierServer.close(), bankServer.close()]);
    },
  };
}

export async function post(url: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(url, { method: 'POST', body, headers });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

export async function get(url: string): Promise<{ status: number; json: any }> {
  const res = await fetch(url);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
