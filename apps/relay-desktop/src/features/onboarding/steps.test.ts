// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { setupProgress, STEPS, type SetupStep } from './steps';

const k = [{ id: 'key_1' }] as never[];
const p = [{ id: 'groq' }] as never[];
const r = [{ name: 'main' }] as never[];
const l = [{ id: 'r1' }] as never[];

const table: [string, Parameters<typeof setupProgress>[0], SetupStep | 'done', SetupStep[]][] = [
  ['empty', { keys: [], providers: [], routes: [], logs: [] }, 'key', []],
  ['key only', { keys: k, providers: [], routes: [], logs: [] }, 'provider', ['key']],
  [
    'key and provider',
    { keys: k, providers: p, routes: [], logs: [] },
    'route',
    ['key', 'provider'],
  ],
  [
    'plus a route',
    { keys: k, providers: p, routes: r, logs: [] },
    'test',
    ['key', 'provider', 'route'],
  ],
  [
    'plus one logged request',
    { keys: k, providers: p, routes: r, logs: l },
    'done',
    ['key', 'provider', 'route', 'test'],
  ],
  [
    'hand-edited: provider and route, no key, no log (a keyless provider needs no key)',
    { keys: [], providers: p, routes: r, logs: [] },
    'test',
    ['key', 'provider', 'route'],
  ],
  [
    'a keyless provider alone',
    { keys: [], providers: p, routes: [], logs: [] },
    'route',
    ['key', 'provider'],
  ],
  [
    'key step skipped on purpose',
    { keys: [], providers: [], routes: [], logs: [], keySkipped: true },
    'provider',
    ['key'],
  ],
];

describe('setupProgress', () => {
  it.each(table)('%s', (_name, input, current, done) => {
    expect(setupProgress(input)).toEqual({ current, done });
  });

  it('lists the four steps in order', () => {
    expect(STEPS).toEqual(['key', 'provider', 'route', 'test']);
  });
});
