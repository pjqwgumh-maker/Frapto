// SPDX-License-Identifier: Apache-2.0
import type { AdminClient } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { ASSISTANT_PORT_METHODS, createAssistantPort, type AssistantPort } from './port';

const WRITE = /put|post|create|delete|update|rotate|disable|enable|test|validate|diff/i;

function fakeClient(): { client: AdminClient; calls: string[] } {
  const calls: string[] = [];
  const all = [
    ...ASSISTANT_PORT_METHODS,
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
      'getConfigToml',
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
});
