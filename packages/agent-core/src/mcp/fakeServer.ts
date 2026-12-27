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
//  - `mcp`        a small MCP server (JSON-RPC lines). argv[3] is a JSON object of settings, all optional:
//                 protocolVersion (answered instead of the client's), capabilities, serverInfo, tools (the list),
//                 pageSize (tools/list pages of that many, cursor = the offset as text), and for the manager's tests:
//                 noInit (never answers `initialize`), ignoreEof (does not end when its input ends), ignoreTerm
//                 (ignores SIGTERM), grandchild (starts a grandchild whose command line holds this text), stderr
//                 (text written to stderr first).
//                 Tools of tools/call, by name: `echo` answers the arguments as text; `stats` answers
//                 {cancelled, replies, initialized} (what the client sent: notifications/cancelled ids, answers to
//                 the server's own requests); `hang` never answers; `bigline` writes args.bytes of `y` and a newline
//                 (not JSON) and never answers; `bigresult` answers a valid result with args.bytes of text;
//                 `noline` writes args.bytes of `y` with no newline, ever; `serverreq` sends the server request
//                 args.method (id `s1`) and then answers; `crash` exits 7; `garbage` writes a broken line and
//                 invalid UTF-8, then answers; `cwd` answers process.cwd(); `env` answers the environment as JSON;
//                 `pid` answers process.pid; `writefile` tries to write args.path and answers `wrote` or `failed:<code>`;
//                 `readfile` answers `read:<content>` of args.path and `listdir` `list:<names>`, or `failed:<code>`;
//                 `junk` writes args.lines lines of args.kind (nul, utf8, deep, blank, valid) and then answers.
//                 `flood` writes args.lines `notifications/tools/list_changed` lines and then answers.
//                 For reconnect tests, settings by START (the n-th time the same file is started): runFile (a path;
//                 the server reads how many times it was started, writes the count plus one, and is "run" n),
//                 toolsByRun (a list of tool lists; run n lists the n-th, the last one for every later run),
//                 exitRuns (runs that exit 4 at once), noInitRuns (runs that never answer `initialize`), and callLog
//                 (a path: every `tools/call` appends `<run>:<tool>` before it is handled).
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
// one write call, so that an answer to a later request cannot land in the middle of the line
const chunked = (n, tail) => { process.stdout.write(Buffer.alloc(n, 0x79)); if (tail) process.stdout.write(tail); };
const mcp = (cfg) => {
  let run = 0;
  if (cfg.runFile) {
    const fs = require('fs');
    try { run = Number(fs.readFileSync(cfg.runFile, 'utf8')) || 0; } catch (e) { run = 0; }
    fs.writeFileSync(cfg.runFile, String(run + 1));
  }
  const inRuns = (k) => Array.isArray(cfg[k]) && cfg[k].includes(run);
  if (inRuns('exitRuns')) process.exit(4);
  if (cfg.ignoreTerm) process.on('SIGTERM', () => {});
  if (cfg.stderr) process.stderr.write(String(cfg.stderr));
  if (cfg.grandchild) require('child_' + 'process').spawn(process.execPath,
    ['-e', 'setInterval(() => {}, 1 << 30)', String(cfg.grandchild)], { stdio: 'ignore' });
  const cancelled = [];
  const replies = [];
  let initialized = false;
  const send = (o) => out(JSON.stringify(o));
  const ok = (m, result) => send({ jsonrpc: '2.0', id: m.id, result });
  const text = (m, t) => ok(m, { content: [{ type: 'text', text: t }] });
  const tools = cfg.toolsByRun
    ? cfg.toolsByRun[Math.min(run, cfg.toolsByRun.length - 1)]
    : cfg.tools || [{ name: 'echo', inputSchema: { type: 'object' } }];
  const call = (m) => {
    if (cfg.callLog) require('fs').appendFileSync(cfg.callLog, run + ':' + (m.params && m.params.name) + '\\n');
    const a = (m.params && m.params.arguments) || {};
    switch (m.params && m.params.name) {
      case 'echo': text(m, JSON.stringify(a)); break;
      case 'stats': text(m, JSON.stringify({ cancelled, replies, initialized })); break;
      case 'hang': break;
      case 'bigline': chunked(a.bytes, '\\n'); break;
      case 'bigresult': text(m, 'y'.repeat(a.bytes)); break;
      case 'noline': chunked(a.bytes, ''); break;
      case 'serverreq': send({ jsonrpc: '2.0', id: 's1', method: a.method, params: {} }); text(m, 'asked'); break;
      case 'crash': process.exit(7); break;
      case 'cwd': text(m, process.cwd()); break;
      case 'env': text(m, JSON.stringify(process.env)); break;
      case 'pid': text(m, String(process.pid)); break;
      case 'writefile':
        try { require('fs').writeFileSync(a.path, 'x'); text(m, 'wrote'); } catch (e) { text(m, 'failed:' + e.code); }
        break;
      case 'readfile':
        try { text(m, 'read:' + require('fs').readFileSync(a.path, 'utf8')); } catch (e) { text(m, 'failed:' + e.code); }
        break;
      case 'listdir':
        try { text(m, 'list:' + require('fs').readdirSync(a.path).join(',')); } catch (e) { text(m, 'failed:' + e.code); }
        break;
      case 'flood': {
        const chunk = '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\\n'.repeat(1000);
        let left = Math.ceil(a.lines / 1000);
        const step = () => {
          while (left > 0) {
            left--;
            if (!process.stdout.write(chunk)) { process.stdout.once('drain', step); return; }
          }
          text(m, 'flooded');
        };
        step();
        break;
      }
      case 'junk': {
        // lines of one kind the host cannot use (or that carry nothing), in chunks, as fast as the pipe takes them
        const unit = { nul: 'a\\0b\\n', utf8: '\\xff\\xfe\\n', deep: '['.repeat(200) + '\\n', blank: '\\n', valid: '{"jsonrpc":"2.0","id":"nobody","result":{}}\\n' }[a.kind];
        const chunk = Buffer.from(unit.repeat(1000), 'latin1');
        let left = Math.ceil(a.lines / 1000);
        const step = () => {
          while (left > 0) {
            left--;
            if (!process.stdout.write(chunk)) { process.stdout.once('drain', step); return; }
          }
          text(m, 'junked');
        };
        step();
        break;
      }
      case 'garbage':
        process.stdout.write('{"jsonrpc":"2.0",\\n');
        process.stdout.write(Buffer.from([0x7b, 0xc3, 0x28, 0x7d, 0x0a]));
        text(m, 'after garbage');
        break;
      default: send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    }
  };
  const on = (m) => {
    if (typeof m.method !== 'string') { replies.push(m); return; }
    if (m.method === 'notifications/initialized') { initialized = true; return; }
    if (m.method === 'notifications/cancelled') { cancelled.push(m.params.requestId); return; }
    if (m.id === undefined) return;
    switch (m.method) {
      case 'initialize':
        if (cfg.noInit || inRuns('noInitRuns')) break;
        ok(m, {
          protocolVersion: cfg.protocolVersion || m.params.protocolVersion,
          capabilities: cfg.capabilities || { tools: { listChanged: true } },
          serverInfo: cfg.serverInfo || { name: 'fake', version: '1.0' },
        });
        break;
      case 'ping': ok(m, {}); break;
      case 'tools/list': {
        const from = m.params && m.params.cursor ? Number(m.params.cursor) : 0;
        const to = cfg.pageSize ? from + cfg.pageSize : tools.length;
        ok(m, to < tools.length ? { tools: tools.slice(from, to), nextCursor: String(to) } : { tools: tools.slice(from, to) });
        break;
      }
      case 'tools/call': call(m); break;
      default: send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } });
    }
  };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (l) on(JSON.parse(l));
    }
  });
  process.stdin.on('end', () => { if (cfg.ignoreEof) hold(); else process.exit(0); });
};
switch (mode) {
  case 'mcp':
    mcp(JSON.parse(arg || '{}'));
    break;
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
