// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_TYPES,
  isEditableType,
  problemsToFields,
  toRequest,
  visibleTypes,
  type KeyRef,
} from './providerTypes';

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  readFileSync(resolve(here, '../../../../../spec/config.schema.json'), 'utf8'),
) as { $defs: { Provider: { properties: { type: { enum: string[] } } } } };
const enumTypes = schema.$defs.Provider.properties.type.enum;

afterEach(() => vi.unstubAllEnvs());

describe('provider types', () => {
  it('lists every chat type in the schema enum', () => {
    const chat = PROVIDER_TYPES.filter((d) => d.category === 'chat' && !d.devOnly).map(
      (d) => d.type,
    );
    expect(chat.sort()).toEqual(['anthropic', 'gemini', 'openai-compat']);
    // every type of the schema is known, none is invented
    expect(PROVIDER_TYPES.map((d) => d.type).sort()).toEqual([...enumTypes].sort());
  });

  it('covers search, image and video as read-only types', () => {
    const readOnly = PROVIDER_TYPES.filter((d) => !isEditableType(d.type)).map((d) => d.type);
    expect(readOnly.sort()).toEqual(
      [
        'tavily',
        'brave',
        'serper',
        'openai-image',
        'bfl',
        'stability',
        'imagen',
        'luma',
        'veo',
      ].sort(),
    );
    expect(
      PROVIDER_TYPES.filter((d) => d.category !== 'chat').every(
        (d) => d.type === 'fake' || !isEditableType(d.type),
      ),
    ).toBe(true);
  });

  it('hides fake unless the e2e flag is set', () => {
    expect(visibleTypes().map((d) => d.type)).not.toContain('fake');
    vi.stubEnv('VITE_FRAPTO_E2E', '1');
    expect(visibleTypes().map((d) => d.type)).toContain('fake');
  });

  it('says which types need a base url', () => {
    const by = Object.fromEntries(PROVIDER_TYPES.map((d) => [d.type, d]));
    expect(by['openai-compat']?.baseUrl).toBe('required');
    expect(by['anthropic']?.baseUrl).toBe('optional');
    expect(by['gemini']?.baseUrl).toBe('optional');
  });
});

describe('toRequest', () => {
  it('only produces references', () => {
    const req = toRequest({
      id: 'groq',
      type: 'openai-compat',
      baseUrl: 'https://api.groq.com/openai/v1',
      keys: ['keychain:groq-main', 'env:GROQ_KEY'],
    });
    expect(req).toEqual({
      id: 'groq',
      type: 'openai-compat',
      base_url: 'https://api.groq.com/openai/v1',
      keys: ['keychain:groq-main', 'env:GROQ_KEY'],
    });
  });

  it('refuses a plain key value at run time and at compile time', () => {
    // @ts-expect-error a value is not a KeyRef
    const bad: KeyRef = 'sk-live-0123456789';
    expect(() => toRequest({ id: 'x', type: 'anthropic', baseUrl: '', keys: [bad] })).toThrowError(
      'invalid_key_reference',
    );
    // the error never carries the text it refused
    try {
      toRequest({ id: 'x', type: 'anthropic', baseUrl: '', keys: [bad] });
    } catch (e) {
      expect(String(e)).not.toContain('sk-live');
    }
  });

  it('leaves out an empty base url and keeps headers and fake as they were', () => {
    const req = toRequest({
      id: 'p',
      type: 'fake',
      baseUrl: '  ',
      keys: [],
      headers: { 'x-team': 'keychain:team' },
      fake: { script: ['ok'] },
    });
    expect(req).toEqual({
      id: 'p',
      type: 'fake',
      keys: [],
      headers: { 'x-team': 'keychain:team' },
      fake: { script: ['ok'] },
    });
  });
});

describe('problemsToFields', () => {
  it('maps keys[0] and base_url to form fields', () => {
    const f = problemsToFields([
      { path: 'keys[0]', message: 'unknown key' },
      { path: 'providers.groq.base_url', message: 'must be http(s)' },
      { path: 'id', message: 'bad id' },
      { message: 'no path' },
    ]);
    expect(f).toEqual({ keys: 'unknown key', baseUrl: 'must be http(s)', id: 'bad id' });
  });

  it('keeps the first message per field', () => {
    expect(
      problemsToFields([
        { path: 'keys[0]', message: 'first' },
        { path: 'keys[1]', message: 'second' },
      ]),
    ).toEqual({ keys: 'first' });
  });
});
