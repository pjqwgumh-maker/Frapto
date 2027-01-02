// SPDX-License-Identifier: Apache-2.0
// The WebView must not import Node-only code. eslint.config.js forbids the Node entry points of
// @frapto/relay-client and @frapto/agent-core and every node:* module under apps/desktop/src.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const eslint = new ESLint({ cwd: root });

const BOUNDARY_RULES = [
  'no-restricted-imports',
  'no-restricted-globals',
  'no-restricted-properties',
];
async function messages(code, file) {
  const [r] = await eslint.lintText(code, { filePath: `${root}${file}` });
  return r.messages.filter((m) => BOUNDARY_RULES.includes(m.ruleId));
}

test('the Node entry of @frapto/relay-client is rejected in the WebView source', async () => {
  const m = await messages(
    "import { x } from '@frapto/relay-client';\nexport { x };\n",
    'apps/desktop/src/a.ts',
  );
  assert.equal(m.length, 1);
  assert.match(m[0].message, /browser/);
});

test('the Node entry of @frapto/agent-core is rejected in the WebView source', async () => {
  const m = await messages(
    "import { x } from '@frapto/agent-core';\nexport { x };\n",
    'apps/desktop/src/a.ts',
  );
  assert.equal(m.length, 1);
});

test('node:* imports are rejected in the WebView source', async () => {
  for (const spec of ['node:fs', 'node:http', 'node:path']) {
    const m = await messages(
      `import * as x from '${spec}';\nexport { x };\n`,
      'apps/desktop/src/a.ts',
    );
    assert.equal(m.length, 1, spec);
  }
});

test('the /browser entries are allowed', async () => {
  const m = await messages(
    "import { x } from '@frapto/relay-client/browser';\nimport { y } from '@frapto/agent-core/browser';\nexport { x, y };\n",
    'apps/desktop/src/a.ts',
  );
  assert.deepEqual(m, []);
});

test('test files and build scripts outside src are exempt (they run in Node)', async () => {
  assert.deepEqual(
    await messages("import fs from 'node:fs';\nexport { fs };\n", 'apps/desktop/src/a.test.ts'),
    [],
  );
  assert.deepEqual(
    await messages("import fs from 'node:fs';\nexport { fs };\n", 'apps/desktop/csp.test.ts'),
    [],
  );
  assert.deepEqual(
    await messages("import fs from 'node:fs';\nexport { fs };\n", 'apps/desktop/vite.config.ts'),
    [],
  );
});

test('other apps are not affected by the WebView restriction', async () => {
  assert.deepEqual(
    await messages("import fs from 'node:fs';\nexport { fs };\n", 'apps/cli/src/a.ts'),
    [],
  );
});

// Review M7: the ban is not only `node:*`. A bare `import 'fs'` is the same Node module, and the Node
// globals do not exist in a WebView either.
test('bare Node builtins are rejected in the WebView source, with and without sub-paths', async () => {
  for (const spec of [
    'fs',
    'fs/promises',
    'http',
    'https',
    'crypto',
    'child_process',
    'buffer',
    'process',
    'path',
    'os',
  ]) {
    const m = await messages(
      `import * as x from '${spec}';\nexport { x };\n`,
      'apps/desktop/src/a.ts',
    );
    assert.equal(m.length, 1, spec);
  }
});

test('Node globals are rejected in the WebView source', async () => {
  for (const code of [
    'export const a = process.platform;',
    'export const a = process.env.X;',
    "export const a = Buffer.from('x');",
    'export const a = new Buffer(1);',
    "export const a = require('x');",
    'export const a = __dirname;',
    'export const a = globalThis.process;',
    'export const a = globalThis.Buffer;',
  ]) {
    const m = await messages(code, 'apps/desktop/src/a.ts');
    assert.ok(m.length >= 1, code);
  }
});

test('the same globals are fine in a test file and in a package that runs in Node', async () => {
  assert.deepEqual(
    await messages('export const a = process.platform;', 'apps/desktop/src/a.test.ts'),
    [],
  );
  assert.deepEqual(await messages("export const a = Buffer.from('x');", 'apps/cli/src/a.ts'), []);
});

test('ordinary browser code and look-alike names pass', async () => {
  const m = await messages(
    "import { useState } from 'react';\nexport const a = [useState, import.meta.env.VITE_WEB_MODE, typeof window, new Uint8Array(1), globalThis.crypto];\n",
    'apps/desktop/src/a.ts',
  );
  assert.deepEqual(m, []);
});

test('the Node entry of @frapto/app-server-client is rejected in the WebView source', async () => {
  for (const spec of ['@frapto/app-server-client/node']) {
    const m = await messages(
      `import { x } from '${spec}';\nexport { x };\n`,
      'apps/desktop/src/coding/a.ts',
    );
    assert.equal(m.length, 1, spec);
    assert.match(m[0].message, /app-server-client/);
  }
});

test('agent-core shell internals are rejected in the WebView source', async () => {
  for (const spec of ['@frapto/agent-core/shell/marker', '@frapto/agent-core/shell/anything']) {
    const m = await messages(
      `import { x } from '${spec}';\nexport { x };\n`,
      'apps/desktop/src/coding/a.ts',
    );
    assert.equal(m.length, 1, spec);
  }
});

test('the main entries of the app-server packages and agent-core/browser are allowed', async () => {
  const m = await messages(
    "import { a } from '@frapto/app-server-client';\nimport { b } from '@frapto/app-server-protocol';\nimport { c } from '@frapto/agent-core/browser';\nexport { a, b, c };\n",
    'apps/desktop/src/coding/a.ts',
  );
  assert.deepEqual(m, []);
});
