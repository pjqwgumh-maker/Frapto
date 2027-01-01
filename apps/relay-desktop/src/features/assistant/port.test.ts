// SPDX-License-Identifier: Apache-2.0
import type { AdminClient } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { ASSISTANT_PORT_METHODS, createAssistantPort, type AssistantPort } from './port';

const WRITE = /put|post|create|delete|update|rotate|disable|enable|test|validate|diff/i;

function fakeClient(): { client: AdminClient; calls: string[] } {
  const calls: string[] = [];
  const all = [
    ...ASSISTANT_PORT_METHODS,
    'getConfigToml',
    'health',
    'putConfig',
    'putConfigToml',
    'validateConfig',
    'diffConfig',
    'createProvider',
    'putProvider',
    'deleteProvider',
    'testProvider',
    'createKey',
    'deleteKey',
    'testKey',
    'enableKey',
    'disableKey',
    'createRoute',
    'putRoute',
    'deleteRoute',
    'getRoute',
    'getProvider',
    'listModels',
  ];
  const client: Record<string, unknown> = {};
  for (const m of all)
    client[m] = vi.fn(() => {
      calls.push(m);
      return Promise.resolve(m);
    });
  return { client: client as unknown as AdminClient, calls };
}

describe('AssistantPort', () => {
  it('AssistantPort has no write methods', () => {
    const { client } = fakeClient();
    const port = createAssistantPort(client);
    const names = Object.keys(port);
    expect(names.sort()).toEqual([...ASSISTANT_PORT_METHODS].sort());
    for (const n of names) expect(n, n).not.toMatch(WRITE);
    expect(
      Object.getOwnPropertyNames(Object.getPrototypeOf(port) ?? {}).filter((n) => WRITE.test(n)),
    ).toEqual([]);
  });

  it('is exactly the reads and chat the brief allows', () => {
    expect([...ASSISTANT_PORT_METHODS].sort()).toEqual([
      'chat',
      'getConfig',
      'getLog',
      'healthDeep',
      'listKeys',
      'listLogs',
      'listProviders',
      'listRoutes',
      'simulateRoute',
    ]);
  });

  it('forwards the listed methods and cannot reach a writer, even by name', async () => {
    const { client, calls } = fakeClient();
    const port = createAssistantPort(client) as unknown as Record<string, unknown>;
    await (port as unknown as AssistantPort).listRoutes();
    expect(calls).toEqual(['listRoutes']);
    for (const w of [
      'putConfig',
      'createKey',
      'deleteKey',
      'disableKey',
      'testKey',
      'putConfigToml',
      '__proto__',
      'constructor',
    ]) {
      expect(
        typeof port[w] === 'function' && w !== 'constructor' && w !== '__proto__'
          ? port[w]
          : undefined,
        w,
      ).toBeUndefined();
    }
    expect(calls).toEqual(['listRoutes']);
  });

  it('sends chat through the chat client when one is given, and only chat', async () => {
    const a = fakeClient();
    const b = fakeClient();
    const port = createAssistantPort(a.client, b.client);
    await port.chat({ model: 'm', messages: [] });
    await port.listRoutes();
    expect(b.calls).toEqual(['chat']);
    expect(a.calls).toEqual(['listRoutes']);
    expect(() => createAssistantPort(a.client, {} as AdminClient)).toThrow();
  });

  it('is frozen: a writer cannot be bolted on later', () => {
    const { client } = fakeClient();
    const port = createAssistantPort(client) as unknown as Record<string, unknown>;
    expect(Object.isFrozen(port)).toBe(true);
    expect(() => {
      port.putConfig = () => 1;
    }).toThrow();
  });

  it('a client that lacks a listed method fails loudly at creation', () => {
    expect(() => createAssistantPort({} as AdminClient)).toThrow();
  });

  it('has no write method at the type level', () => {
    const { client } = fakeClient();
    const port: AssistantPort = createAssistantPort(client);
    // @ts-expect-error a write method is not part of the port
    void port.putConfig;
    // @ts-expect-error a key write is not part of the port
    void port.deleteKey;
    expect(true).toBe(true);
  });

  it('has no way to the raw config file', () => {
    const { client } = fakeClient();
    const port = createAssistantPort(client) as unknown as Record<string, unknown>;
    expect(port.getConfigToml).toBeUndefined();
    expect(ASSISTANT_PORT_METHODS as readonly string[]).not.toContain('getConfigToml');
  });

  it('pins view=assistant: a caller cannot name another view', async () => {
    const seen: unknown[] = [];
    const client = {
      ...Object.fromEntries(ASSISTANT_PORT_METHODS.map((m) => [m, () => Promise.resolve(null)])),
      getConfig: (o: unknown) => {
        seen.push(o);
        return Promise.resolve({});
      },
    } as unknown as AdminClient;
    const port = createAssistantPort(client);
    const ac = new AbortController();
    await port.getConfig();
    await (port.getConfig as (o: unknown) => Promise<unknown>)({ view: 'effective' });
    await (port.getConfig as (o: unknown) => Promise<unknown>)({ view: undefined });
    await port.getConfig({ signal: ac.signal });
    await (port.getConfig as (o: unknown) => Promise<unknown>)({
      signal: 'not a signal',
      view: 'x',
    });
    expect(seen).toEqual([
      { view: 'assistant' },
      { view: 'assistant' },
      { view: 'assistant' },
      { signal: ac.signal, view: 'assistant' },
      { view: 'assistant' },
    ]);
  });

  it('listKeys never hands out masked or ref, whatever the client returns', async () => {
    const client = {
      ...Object.fromEntries(ASSISTANT_PORT_METHODS.map((m) => [m, () => Promise.resolve(null)])),
      listKeys: () =>
        Promise.resolve({
          keys: [{ id: 'k', name: 'n', ref: 'keychain:n', masked: '…wxyz', scheme: 'keychain' }],
        }),
    } as unknown as AdminClient;
    const r = await createAssistantPort(client).listKeys();
    expect(JSON.stringify(r)).not.toContain('wxyz');
    expect(JSON.stringify(r)).not.toContain('keychain:n');
    expect(r.keys[0]).toMatchObject({ id: 'k', name: 'n' });
    const none = {
      ...Object.fromEntries(ASSISTANT_PORT_METHODS.map((m) => [m, () => Promise.resolve(null)])),
      listKeys: () => Promise.resolve(undefined),
    } as unknown as AdminClient;
    expect(await createAssistantPort(none).listKeys()).toEqual({ keys: [] });
  });
});
