// SPDX-License-Identifier: Apache-2.0
//
// A stand-in for an MCP server for the end-to-end tests: a plain Node script (no build, no import of the repository),
// started by the BUILT CLI as `node fakeMcpServer.mjs '<json settings>'`. It speaks one JSON-RPC message per line on
// stdin and stdout, as an MCP stdio server does. The settings (argv[2], all optional) are written by the test, and the
// test puts a unique `tag` in them, so that /proc can tell this server (and its grandchild) from every other process.
//
//   tools        [{ name, description?, inputSchema?, mode?, result?, bytes? }]. What a call does, by `mode`:
//                  (none) answers `result`, or the text of the file `resultFile` (default: the arguments as JSON)
//                  crash      exits 7 without an answer
//                  hang       never answers
//                  bigline    writes `bytes` of text and a newline (not JSON), never answers
//                  noline     writes `bytes` of text and no newline, ever, never answers
//                  env        answers the whole environment of this process as JSON
//   toolsByRun   a list of tool lists: the n-th START of this server (see runFile) lists the n-th (the last for later ones)
//   runFile      a path: the file counts the starts (this is start `n`), so that a test can see the retries
//   callLog      a path: every tools/call appends `<run>:<tool>` before it is handled
//   exitRuns     starts that exit 4 at once
//   stderr       text written to stderr at start; stderrFile: the same, read from a file (cli.toml refuses a secret in
//                `args`, so a test that wants a key-shaped canary in the output puts it in a file)
//   grandchild   starts a grandchild (same process group) that holds this text in its command line
//   ignoreEof    keeps running when its input ends; ignoreTerm: SIGTERM is ignored too (only SIGKILL ends it)
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const cfg = JSON.parse(process.argv[2] ?? '{}');
let run = 0;
if (cfg.runFile) {
  try {
    run = Number(readFileSync(cfg.runFile, 'utf8')) || 0;
  } catch {
    run = 0;
  }
  writeFileSync(cfg.runFile, String(run + 1));
}
if (Array.isArray(cfg.exitRuns) && cfg.exitRuns.includes(run)) process.exit(4);
if (cfg.ignoreTerm) process.on('SIGTERM', () => {});
if (cfg.stderr) process.stderr.write(String(cfg.stderr));
if (cfg.stderrFile) process.stderr.write(readFileSync(cfg.stderrFile, 'utf8'));
if (cfg.grandchild) {
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', String(cfg.grandchild)], {
    stdio: 'ignore',
  });
}

const tools = cfg.toolsByRun
  ? cfg.toolsByRun[Math.min(run, cfg.toolsByRun.length - 1)]
  : (cfg.tools ?? [{ name: 'echo' }]);
const listed = tools.map((t) => ({
  name: t.name,
  description: t.description ?? `the ${t.name} tool`,
  inputSchema: t.inputSchema ?? { type: 'object' },
}));

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const answer = (m, text) =>
  send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } });

function call(m) {
  const name = m.params?.name;
  if (cfg.callLog) appendFileSync(cfg.callLog, `${run}:${name}\n`);
  const t = tools.find((x) => x.name === name);
  if (t === undefined) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    return;
  }
  switch (t.mode) {
    case 'crash':
      process.exit(7);
      break;
    case 'hang':
      break;
    case 'bigline':
      process.stdout.write(Buffer.alloc(t.bytes, 0x79));
      process.stdout.write('\n');
      break;
    case 'noline':
      process.stdout.write(Buffer.alloc(t.bytes, 0x79));
      break;
    case 'env':
      answer(m, JSON.stringify(process.env));
      break;
    default:
      answer(
        m,
        t.resultFile
          ? readFileSync(t.resultFile, 'utf8')
          : (t.result ?? JSON.stringify(m.params?.arguments ?? {})),
      );
  }
}

function on(m) {
  if (typeof m.method !== 'string' || m.id === undefined) return; // notifications and answers need no reply
  switch (m.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'fake', version: '1.0' },
        },
      });
      break;
    case 'ping':
      send({ jsonrpc: '2.0', id: m.id, result: {} });
      break;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: m.id, result: { tools: listed } });
      break;
    case 'tools/call':
      call(m);
      break;
    default:
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line) on(JSON.parse(line));
  }
});
process.stdin.on('end', () => {
  if (cfg.ignoreEof) setInterval(() => {}, 1 << 30);
  else process.exit(0);
});
