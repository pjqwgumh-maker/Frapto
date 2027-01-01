// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Text that Relay, a provider or the model wrote is not ours: it can echo a value the person typed,
 * and it is in no language we chose. The newest features (assistant, simulate, logs) show a fixed
 * sentence chosen by a code instead, and `coverage.test.ts` enforces that on their folders.
 *
 * The screens of Phase 2a-2 still print the relay's own validation text. That is a known gap, not a
 * decision (followups 3.4). This test makes the gap a closed list: EVERY non-test source file that
 * reads `.message`, `.detail`, `.problems` or `.stack` of something is named below with what it
 * does with it. A new file that reads one fails here, and so does a file on the list that no longer
 * does, so the list cannot rot. To add a file, decide whether the text reaches the screen; if it does
 * it is peer text and belongs in followups 3.4 as well.
 */
const SRC = join(import.meta.dirname, '..');
const FIELD = /^(message|detail|problems|stack)$/;

/** RENDERS: the text reaches the DOM. LOCAL: our own parser or plumbing, never shown as it is. */
const ALLOWED: Record<string, 'RENDERS' | 'LOCAL'> = {
  'features/assistant/reply/proposal.ts': 'LOCAL', // the TOML parser's own code ('empty'), in the assistant
  'features/config/ConfigScreen.tsx': 'RENDERS', // banner: `[type, message]` of a failed read or save
  'features/config/Problems.tsx': 'RENDERS', // the relay's validation problems of the config
  'features/config/tomlCheck.ts': 'LOCAL', // the TOML parser's own message, first line
  'features/config/useConfigEditor.ts': 'LOCAL', // carries the problems to Problems.tsx
  'features/keys/AddKeyDialog.tsx': 'RENDERS', // the relay's message for a refused key
  'features/keys/KeyRow.tsx': 'RENDERS', // the relay's message for a failed key check
  'features/keys/KeysScreen.tsx': 'RENDERS', // the relay's message for a failed action
  'features/keys/ProbeLine.tsx': 'RENDERS', // `probe.detail` of a connection check
  'features/providers/ProviderForm.tsx': 'RENDERS', // problems, warnings and failures of a save
  'features/providers/ProvidersScreen.tsx': 'RENDERS', // the relay's message for a failed action
  'features/providers/providerTypes.ts': 'LOCAL', // maps problems to fields (rendered by the form)
  'features/routes/CreateRouteDialog.tsx': 'RENDERS', // the relay's problems for a refused route
  'features/routes/DeleteRouteDialog.tsx': 'RENDERS', // the relay's message for a failed delete
  'features/routes/Patchbay.tsx': 'LOCAL', // passes the problems on to TargetJack
  'features/routes/RoutesScreen.tsx': 'LOCAL', // passes the problems on to Patchbay / TargetJack
  'features/routes/TargetJack.tsx': 'RENDERS', // the relay's problems for a target
  'features/routes/layout.ts': 'LOCAL', // groups problems by route / target
  'features/routes/saveRoute.ts': 'RENDERS', // `[type, message]` for a failed save
  'features/routes/useRouteEditor.ts': 'LOCAL', // carries the problems to the screen
  'features/test/TestChatScreen.tsx': 'RENDERS', // `ServerText`: the relay's message of a failed chat
  'features/test/useTestChat.ts': 'RENDERS', // the reply's own content, and the relay's message
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

const isTest = (p: string) => /\.test\.tsx?$/.test(p) || /[/\\]testkit[^/\\]*$/.test(p);

function readers(root: string = SRC): string[] {
  const found = new Set<string>();
  for (const f of walk(root).filter((x) => !isTest(x))) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n) && FIELD.test(n.name.text))
        found.add(relative(root, f).split('\\').join('/'));
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...found].sort();
}

describe('which files read the text of an error or a reply', () => {
  it('is exactly the list above: a new reader fails, and so does a stale entry', () => {
    expect(readers()).toEqual(Object.keys(ALLOWED).sort());
  });

  it('the newest features are not on it, but for the parser that reads its own code', () => {
    for (const f of Object.keys(ALLOWED))
      if (f !== 'features/assistant/reply/proposal.ts')
        expect(f).not.toMatch(
          /^features\/(assistant|logs)\/|^features\/routes\/(simulate\/|SimulateSlot)/,
        );
  });

  it('the scan itself sees a reader, and nothing in a file that only names the words', () => {
    // an empty scan would make the list test pass for the wrong reason
    const dir = mkdtempSync(join(tmpdir(), 'peertext-'));
    try {
      writeFileSync(join(dir, 'leaks.tsx'), 'export const x = (e: Error) => e.message;\n');
      writeFileSync(
        join(dir, 'inert.ts'),
        "export const k = 'message'; const o = { message: 1 };\n",
      );
      writeFileSync(join(dir, 'leaks.test.ts'), 'export const t = (e: Error) => e.message;\n');
      expect(readers(dir)).toEqual(['leaks.tsx']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
