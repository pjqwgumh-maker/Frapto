// SPDX-License-Identifier: Apache-2.0
import { toAssistantSafeKey, type AdminClient, type AssistantSafeKey } from '@frapto/api-client';

/**
 * Everything the assistant may call on the relay: reads, a dry-run simulate, and chat.
 * Writers (put, create, delete, enable, disable, test, validate, diff) are not in the
 * type and not on the object `createAssistantPort` returns, so no assistant code can
 * reach one even by a cast. The raw config file is not here either: it can hold
 * hand-written secrets and the relay says it is never shown to an assistant. The config comes
 * only as `view=assistant`, which the port pins; a caller cannot ask for another view.
 * (An ESLint rule also rejects writer names in this folder, but the frozen object is the guarantee.)
 */
export const ASSISTANT_PORT_METHODS = [
  'getConfig',
  'listRoutes',
  'listProviders',
  'listKeys',
  'healthDeep',
  'listLogs',
  'getLog',
  'simulateRoute',
  'chat',
] as const;

type Plain = Exclude<(typeof ASSISTANT_PORT_METHODS)[number], 'getConfig' | 'listKeys'>;

export interface AssistantPort extends Pick<AdminClient, Plain> {
  /** Always `GET /config?view=assistant`: there is no way to name a view. */
  getConfig(o?: { signal?: AbortSignal }): ReturnType<AdminClient['getConfig']>;
  /** Keys without `masked` and `ref`. */
  listKeys(o?: { signal?: AbortSignal }): Promise<{ keys: AssistantSafeKey[] }>;
}

/**
 * A frozen object holding only the allowed methods of `client`. `chat` may come from another client
 * of the same relay (one with a longer time limit for the model call).
 */
export function createAssistantPort(client: AdminClient, chatClient?: AdminClient): AssistantPort {
  const port: Record<string, unknown> = {};
  for (const name of ASSISTANT_PORT_METHODS) {
    const fn = client[name] as unknown;
    if (typeof fn !== 'function') throw new TypeError(`AdminClient lacks ${name}`);
    port[name] = (fn as (...a: unknown[]) => unknown).bind(client);
  }
  const signalOf = (o: unknown): { signal?: AbortSignal } => {
    const s = typeof o === 'object' && o !== null ? (o as { signal?: unknown }).signal : undefined;
    return s instanceof AbortSignal ? { signal: s } : {};
  };
  if (chatClient) {
    if (typeof chatClient.chat !== 'function') throw new TypeError('AdminClient lacks chat');
    port.chat = chatClient.chat.bind(chatClient);
  }
  port.getConfig = (o?: unknown) => client.getConfig({ ...signalOf(o), view: 'assistant' });
  port.listKeys = async (o?: unknown) => {
    const r = await client.listKeys(signalOf(o));
    return { keys: (Array.isArray(r?.keys) ? r.keys : []).map(toAssistantSafeKey) };
  };
  return Object.freeze(port) as unknown as AssistantPort;
}
