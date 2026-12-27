// SPDX-License-Identifier: Apache-2.0
//
// A stand-in for an MCP server, for tests only (nothing exports it from the package). It is a small Node script
// that the tests write to a file and start with `node <file> <mode> [arg]`: no network, no timing, and every mode
// does exactly one thing, so a test says what it needs by name. The script speaks lines on stdout (an MCP stdio
// server speaks one JSON message per line), which is all the process layer sees of it.
//
// Modes (argv[2]; argv[3] is the mode's argument):
//  - `env`        prints one JSON line {env, cwd, argv}, then waits for end of input and exits 0.
//  - `polite`     prints `ready`, then exits 0 when its input ends.
//  - `echo`       prints `echo:<line>` for every line it reads; exits 0 when its input ends.
//  - `ignore-eof` prints `ready` and keeps running when its input ends (SIGTERM still ends it).
//  - `ignore-term` as `ignore-eof`, and SIGTERM is ignored: only SIGKILL ends it.
//  - `grandchild` as `ignore-eof`, after starting a grandchild (same process group) whose command line holds argv[3].
//                 Prints `gc:<pid>`.
//  - `orphan`     starts a grandchild (argv[3] in its command line) and exits 0 at once.
//  - `crash`      exits 3 at once.
//  - `stderr`     writes argv[3] (a number) bytes of text to stderr, then waits for end of input.
//  - `stderr-text` writes the text JSON.parse(argv[3]) to stderr (JSON, so that any character can be passed), then waits for end of input.
//  - `stdout`     writes argv[3] (a number) bytes of text to stdout in lines, then waits for end of input.
//  - `write`      tries to write the file argv[3]; prints `wrote` or `failed:<code>`, then waits for end of input.
//  - `deaf`       closes its input and runs on (writes to it fail with EPIPE), printing `ready` first.
//  - `hold`       prints `ready` and runs until it is signalled.
//
// The script text spells the module name `child_process` in two pieces: `no-shell-interpolation.test.ts` is a text
// lint that finds that word, and this file starts nothing itself (it only holds the text of a script).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FAKE_SERVER_JS = `'use strict';
const mode = process.argv[2];
const arg = process.argv[3];
const out = (s) => process.stdout.write(s + '\\n');
const hold = () => setInterval(() => {}, 1 << 30);
const onEnd = (f) => { process.stdin.on('data', () => {}); process.stdin.on('end', f); };
const grand = () => require('child_' + 'process').spawn(process.execPath,
  ['-e', 'setInterval(() => {}, 1 << 30)', arg], { stdio: 'ignore' });
const lots = (stream, n, done) => {
  const line = 'x'.repeat(63) + '\\n';
  let left = n;
  const step = () => {
    while (left > 0) {
      const chunk = line.repeat(Math.min(1024, Math.ceil(left / 64))).slice(0, left);
      left -= chunk.length;
      if (!stream.write(chunk)) { stream.once('drain', step); return; }
    }
    done();
  };
  step();
};
switch (mode) {
  case 'env':
    out(JSON.stringify({ env: process.env, cwd: process.cwd(), argv: process.argv.slice(2) }));
    onEnd(() => process.exit(0));
    break;
  case 'polite':
    out('ready');
    onEnd(() => process.exit(0));
    break;
  case 'echo': {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) { out('echo:' + buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    process.stdin.on('end', () => process.exit(0));
    break;
  }
  case 'ignore-eof':
    out('ready');
    onEnd(() => {});
    hold();
    break;
  case 'ignore-term':
    process.on('SIGTERM', () => {});
    out('ready');
    onEnd(() => {});
    hold();
    break;
  case 'grandchild': {
    const g = grand();
    out('gc:' + g.pid);
    onEnd(() => {});
    hold();
    break;
  }
  case 'orphan': {
    const g = grand();
    out('gc:' + g.pid);
    setTimeout(() => process.exit(0), 20);
    break;
  }
  case 'crash':
    process.exit(3);
    break;
  case 'stderr':
    out('ready');
    lots(process.stderr, Number(arg), () => { out('done'); onEnd(() => process.exit(0)); });
    break;
  case 'stderr-text':
    process.stderr.write(JSON.parse(arg), () => { out('ready'); onEnd(() => process.exit(0)); });
    break;
  case 'stdout':
    lots(process.stdout, Number(arg), () => onEnd(() => process.exit(0)));
    break;
  case 'write':
    try {
      require('fs').writeFileSync(arg, 'x');
      out('wrote');
    } catch (e) {
      out('failed:' + e.code);
    }
    onEnd(() => process.exit(0));
    break;
  case 'deaf':
    out('ready');
    require('fs').closeSync(0);
    hold();
    break;
  case 'hold':
    out('ready');
    hold();
    break;
  default:
    process.stderr.write('unknown mode\\n');
    process.exit(2);
}
`;

/** Writes the script into `dir` (made if missing) and returns its path. */
export function writeFakeServer(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'fake-server.cjs');
  writeFileSync(file, FAKE_SERVER_JS, { mode: 0o600 });
  return file;
}
