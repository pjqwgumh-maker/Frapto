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
//   main -> worker  { t: 'scan', id, text, max, cut, before } worker -> main { t: 'result', id, hits }
//                                                                          | { t: 'fail', id, message }
// `hits` are [lineNumber, excerpt, line length in UTF-16 units, excerpt start], at most `max` of them, in order.
// A line of at most `cut` units is returned whole (start 0); a longer line is returned as a window of `cut` units
// that starts `before` units ahead of the first match (or at the end of the line, if the match is near it), so a
// match deep inside a long line is visible. Lines end at "\n"; a "\r" before it is dropped; a final newline does
// not start an empty line. `fail` is what V8 throws while running a pattern (e.g. "Regular expression too large").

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
    try {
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
        const found = re.exec(l);
        if (found !== null) {
          let s = 0;
          if (l.length > m.cut) {
            s = Math.max(0, Math.min(found.index - m.before, l.length - m.cut));
            const c = l.charCodeAt(s);
            if (s > 0 && c >= 0xdc00 && c <= 0xdfff) s++;
          }
          hits.push([line, l.length > m.cut ? l.slice(s, s + m.cut) : l, l.length, s]);
        }
        start = end + 1;
        line++;
      }
      parentPort.postMessage({ t: 'result', id: m.id, hits });
    } catch (e) {
      parentPort.postMessage({ t: 'fail', id: m.id, message: String((e && e.message) || e).slice(0, 300) });
    }
  }
});
`;
