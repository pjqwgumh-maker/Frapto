// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import type { LampState } from '@frapto/ui';
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { keyLamp } from './keyState';

export type SecretResult =
  { ok: true; key: Schemas['Key'] } | { ok: false; error: AdminApiError | NetworkError };

/** The field was empty: nothing was sent. Fixed text; it never contains input. */
export const VALUE_REQUIRED = 'value_required';

/**
 * The only door a key's value goes through. The input is uncontrolled, so React
 * never holds the text: it lives in the DOM field until `submit` reads it, is
 * wiped from the field as soon as the request has been handed over, and the local
 * variable is dropped when the request ends. There is no useMutation here on
 * purpose: its `variables` would keep the value in the mutation cache.
 */
export function useSecretSubmit(): {
  inputRef: RefObject<HTMLInputElement | null>;
  submit(opts: { name: string; replace?: boolean }): Promise<SecretResult>;
  clear(): void;
} {
  const { client } = useConnection();
  const inputRef = useRef<HTMLInputElement>(null);

  const clear = useCallback(() => {
    if (inputRef.current) inputRef.current.value = '';
  }, []);

  // By the time a cleanup runs the ref is already detached, so keep the element itself.
  useEffect(() => {
    const el = inputRef.current;
    return () => {
      if (el) el.value = '';
    };
  }, []);

  const submit = useCallback(
    async (opts: { name: string; replace?: boolean }): Promise<SecretResult> => {
      const el = inputRef.current;
      let value: string | undefined = el?.value ?? '';
      try {
        if (value === '') {
          return {
            ok: false,
            error: new AdminApiError({
              status: 422,
              type: VALUE_REQUIRED,
              message: 'the value is empty',
            }),
          };
        }
        if (!client) return { ok: false, error: new NetworkError('not connected to Relay') };
        const pending = client.createKey({
          name: opts.name,
          value,
          ...(opts.replace ? { replace: true } : {}),
        });
        // The request owns the text now: take it off the screen while it is in flight.
        if (el) el.value = '';
        value = undefined;
        return { ok: true, key: await pending };
      } catch (e) {
        // Anything that is not one of the two sanitised kinds is replaced, never shown.
        if (e instanceof AdminApiError || e instanceof NetworkError) return { ok: false, error: e };
        return { ok: false, error: new NetworkError('the request failed') };
      } finally {
        value = undefined;
        if (el) el.value = '';
      }
    },
    [client],
  );

  return { inputRef, submit, clear };
}

/** A key as an AI assistant may see it: the lamp, never `masked` or `ref`. (Phase 2b) */
export type AssistantSafeKey = Pick<
  Schemas['Key'],
  'id' | 'name' | 'scheme' | 'disabled' | 'orphan'
> & { state: LampState };

export function toAssistantSafeKey(k: Schemas['Key']): AssistantSafeKey {
  return {
    id: k.id,
    name: k.name,
    scheme: k.scheme,
    disabled: k.disabled,
    orphan: k.orphan,
    state: keyLamp(k),
  };
}
