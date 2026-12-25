// SPDX-License-Identifier: Apache-2.0
//
// The code of the thread that runs a model-supplied regular expression. It is a self-contained STRING, started
// with `new Worker(src, { eval: true })`: no separate file to find at run time (`new URL(..., import.meta.url)`
// breaks in a single-file bundle and in a `bun --compile` binary), and nothing from this package is imported
// into it. It has no access to the workspace, the file system or the network by design: the main thread reads the
// files (through the workspace rules) and sends the TEXT; this thread only runs `RegExp.prototype.test` on lines.
//
// Why a thread: a pattern such as `(a+)+$` takes exponential time on a line such as `aaaa...ab`, and V8 runs a
// regular expression to completion on the thread that called it. A thread can be `terminate()`d from outside
// while it is inside the regular expression (V8 checks for the termination request in the backtracking loop);
// the main thread never runs the pattern, so it stays responsive and enforces the deadline.
//
// Protocol (structured clone messages):
//   main -> worker  { t: 'init', pattern, flags }            worker -> main  { t: 'ready' } | { t: 'bad', message }
//   main -> worker  { t: 'scan', id, text, max, cut }        worker -> main  { t: 'result', id, hits }
// `hits` are [lineNumber, firstCut+1 units of the line, line length in UTF-16 units], at most `max` of them, in
// order. Lines end at "\n"; a "\r" before it is dropped; a final newline does not start an empty line.

export const GREP_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort } = require('node:worker_threads');
let re = null;
parentPort.on('message', (m) => {
  if (m.t === 'init') {
    try {
      re = new RegExp(m.pattern, m.flags);
      parentPort.postMessage({ t: 'ready' });
    } catch (e) {
      parentPort.postMessage({ t: 'bad', message: String((e && e.message) || e).slice(0, 300) });
    }
    return;
  }
  if (m.t === 'scan') {
    const text = m.text;
    const n = text.length;
    const hits = [];
    let start = 0;
    let line = 1;
    while (start < n && hits.length < m.max) {
      let end = text.indexOf('\n', start);
      if (end === -1) end = n;
      let stop = end;
      if (stop > start && text.charCodeAt(stop - 1) === 13) stop--;
      const l = text.slice(start, stop);
      if (re.test(l)) hits.push([line, l.length > m.cut ? l.slice(0, m.cut) : l, l.length]);
      start = end + 1;
      line++;
    }
    parentPort.postMessage({ t: 'result', id: m.id, hits });
  }
});
`;
