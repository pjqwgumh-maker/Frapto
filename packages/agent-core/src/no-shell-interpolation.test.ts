// SPDX-License-Identifier: Apache-2.0
//
// The rule behind "the CLI never builds a shell string out of anything but the model's own command text": only
// `agent-core/src/shell/exec.ts` may start a process. Any other source file that imports `child_process`, asks
// for `shell: true`, calls `exec(` / `execSync(` or reaches for another way to spawn fails this test. Test files
// and `relay-testkit` (which starts the real relay binary with an argv) are not scanned.
//
// This is a LINT, not a security boundary: it reads text, so it can be fooled on purpose (a `//` inside a string
// literal, `import('node:child' + '_process')`, `process.getBuiltinModule`). It catches the honest mistake; code
// review and the permission engine are what stand against a hostile change.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ALLOWED = join('packages', 'agent-core', 'src', 'shell', 'exec.ts');
// The MCP server process (stdio) is the second place in agent-core: an argv, no shell, the same rules.
const ALLOWED_SERVER = join('packages', 'agent-core', 'src', 'shell', 'serverProcess.ts');
// The app-server client's Node entry starts `frapto app-server` with an argv (never a shell string); like exec.ts it still
// may not ask for a shell, and nothing else may import child_process.
const ALLOWED_SPAWN = join('packages', 'app-server-client', 'src', 'node.ts');
const allowedSet = [ALLOWED, ALLOWED_SERVER, ALLOWED_SPAWN].map((a) => a.split(sep).join('/'));

const RULES: readonly { name: string; re: RegExp }[] = [
  { name: 'imports child_process', re: /child_process/ },
  { name: 'shell: true', re: /\bshell\s*:\s*true\b/ },
  { name: 'calls exec( or execSync(', re: /(?<![.\w$])(?:exec|execSync)\s*\(/ },
  {
    name: 'uses another spawn API',
    re: /\bBun\s*\.\s*(?:spawn|spawnSync|\$)\b|\bDeno\s*\.\s*Command\b|\bprocess\s*\.\s*binding\s*\(|posix_spawn/,
  },
];

/** The source without comments (good enough for a lint: a comment that mentions `exec(` must not fail it). */
function stripComments(text: string): string {
  let inBlock = false;
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    for (;;) {
      const start = line.indexOf('/*');
      if (start === -1) break;
      const end = line.indexOf('*/', start + 2);
      if (end === -1) {
        line = line.slice(0, start);
        inBlock = true;
        break;
      }
      line = line.slice(0, start) + line.slice(end + 2);
    }
    out.push(line.replace(/(^|\s)\/\/.*$/, '$1'));
  }
  return out.join('\n');
}

export function violations(text: string): string[] {
  const code = stripComments(text);
  return RULES.filter((r) => r.re.test(code)).map((r) => r.name);
}

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) sourceFiles(p, found);
    else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) && !/\.test\.[^.]+$/.test(name))
      found.push(p);
  }
  return found;
}

function scannedFiles(): string[] {
  const dirs: string[] = [];
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    if (pkg === 'relay-testkit') continue;
    const src = join(ROOT, 'packages', pkg, 'src');
    if (existsDir(src)) dirs.push(src);
  }
  const cli = join(ROOT, 'apps', 'cli', 'src');
  if (existsDir(cli)) dirs.push(cli);
  return dirs.flatMap((d) => sourceFiles(d));
}

function existsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

describe('no shell interpolation', () => {
  it('spawn is only called from exec.ts and serverProcess.ts: child_process is imported only there (and by the app-server client), and no source file uses shell: true, exec( or execSync(', () => {
    const files = scannedFiles();
    expect(files.length).toBeGreaterThan(20); // the scan really looked at the code base
    const bad: string[] = [];
    const importers: string[] = [];
    for (const f of files) {
      const rel = relative(ROOT, f).split(sep).join('/');
      const v = violations(readFileSync(f, 'utf8'));
      if (v.includes('imports child_process')) importers.push(rel);
      if (allowedSet.includes(rel)) {
        // the files that may start processes: it still may not ask for a shell string
        for (const name of v) if (name !== 'imports child_process') bad.push(`${rel}: ${name}`);
        continue;
      }
      for (const name of v) bad.push(`${rel}: ${name}`);
    }
    expect(bad).toEqual([]);
    expect(importers.sort()).toEqual([...allowedSet].sort());
  });

  it('the scanner catches what it is meant to catch and ignores comments and regex .exec', () => {
    expect(violations(`import { spawn } from 'node:child_process';`)).toContain(
      'imports child_process',
    );
    expect(violations(`const cp = require('child_process');`)).toContain('imports child_process');
    expect(violations(`await import("node:child_process")`)).toContain('imports child_process');
    expect(violations(`spawn(cmd, args, { shell: true })`)).toContain('shell: true');
    expect(violations(`spawn(cmd, { shell:true })`)).toContain('shell: true');
    expect(violations(`exec('ls ' + dir)`)).toContain('calls exec( or execSync(');
    expect(violations(`  execSync (cmd)`)).toContain('calls exec( or execSync(');
    expect(violations(`cp.exec(cmd)`)).toEqual([]); // a method of something else is caught by the import rule
    expect(violations(`Bun.spawn(['ls'])`)).toContain('uses another spawn API');
    // not violations
    expect(violations(`const m = /a(b)/.exec(text);`)).toEqual([]);
    expect(violations(`re.exec(s); other.execSync`)).toEqual([]);
    expect(violations(`spawn(file, args, { shell: false })`)).toEqual([]);
    expect(violations(`// never use child_process or shell: true or exec(`)).toEqual([]);
    expect(violations(`/* child_process\n exec( */ const a = 1;`)).toEqual([]);
    expect(violations(`const url = 'http://x'; // exec(`)).toEqual([]);
    expect(violations(`execFile('taskkill', args)`)).toEqual([]);
  });
});
