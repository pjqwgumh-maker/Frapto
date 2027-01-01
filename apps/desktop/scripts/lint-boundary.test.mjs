// SPDX-License-Identifier: Apache-2.0
// The WebView must not import Node-only code. eslint.config.js forbids the Node entry points of
// @frapto/relay-client and @frapto/agent-core and every node:* module under apps/desktop/src.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const eslint = new ESLint({ cwd: root });

async function messages(code, file) {
  const [r] = await eslint.lintText(code, { filePath: `${root}${file}` });
  return r.messages.filter((m) => m.ruleId === 'no-restricted-imports');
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
