// SPDX-License-Identifier: Apache-2.0
import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../../../..') + '/';
const eslint = new ESLint({ cwd: root });
const DIR = 'apps/relay-desktop/src/features/assistant';

async function lint(code: string, file: string): Promise<string[]> {
  const [r] = await eslint.lintText(code, { filePath: `${root}${file}` });
  return r!.messages.map((m) => `${m.ruleId}: ${m.message}`);
}

describe('assistant lint rules', () => {
  it('linting putConfig inside the assistant fails', async () => {
    const m = await lint(
      'export function f(c: { putConfig(): void }) { c.putConfig(); }\n',
      `${DIR}/x.ts`,
    );
    expect(m.some((x) => x.startsWith('no-restricted-syntax') && /write/i.test(x))).toBe(true);
  });
  it.each([
    ['deleteKey', "c.deleteKey('k')"],
    ['putConfigToml', 'c.putConfigToml(a, b)'],
    ['createRoute', 'c.createRoute(r)'],
    ['bracket access', "c['disableKey']('k')"],
    ['destructuring', 'const { putRoute } = c; void putRoute'],
    ['a property of a literal', 'const o = { enableKey: 1 }; void o'],
    ['testKey', 'c.testKey(k)'],
  ])('flags %s', async (_n, body) => {
    const m = await lint(
      `type C = Record<string, (...a: unknown[]) => unknown>;\nexport function f(c: C, a: unknown, b: unknown, r: unknown, k: unknown) { ${body}; }\n`,
      `${DIR}/y.ts`,
    );
    expect(
      m.some((x) => /write/i.test(x)),
      body,
    ).toBe(true);
  });
  it('flags a direct AdminClient import, but port.ts may', async () => {
    const code =
      "import type { AdminClient } from '@frapto/api-client';\nexport type A = AdminClient;\n";
    expect(
      (await lint(code, `${DIR}/z.ts`)).some((x) => x.startsWith('no-restricted-imports')),
    ).toBe(true);
    const code2 =
      "import { createAdminClient } from '@frapto/api-client';\nvoid createAdminClient;\n";
    expect(
      (await lint(code2, `${DIR}/context/z.ts`)).some((x) => x.startsWith('no-restricted-imports')),
    ).toBe(true);
    expect(await lint(code, `${DIR}/port.ts`)).toEqual([]);
  });
  it('allows the safe parts of the api client', async () => {
    const code =
      "import { toAssistantSafeKey, type Schemas } from '@frapto/api-client';\nvoid toAssistantSafeKey; export type S = Schemas['Key'];\n";
    expect(await lint(code, `${DIR}/context/s.ts`)).toEqual([]);
  });
  it('still forbids hardcoded UI text there', async () => {
    const m = await lint('export const A = () => <p>hello</p>;\n', `${DIR}/A.tsx`);
    expect(m.some((x) => /Hardcoded/.test(x))).toBe(true);
  });
  it('the same code outside the assistant is not restricted', async () => {
    expect(
      await lint(
        'export function f(c: Record<string, () => void>) { c.putConfig(); }\n',
        'apps/relay-desktop/src/features/config/q.ts',
      ),
    ).toEqual([]);
  });
});
